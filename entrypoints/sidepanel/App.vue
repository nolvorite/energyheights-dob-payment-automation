<script lang="ts" setup>
import { computed, onMounted, onUnmounted, ref, watch, watchEffect } from 'vue';
import { browser } from 'wxt/browser';
import {
  checkDataExtractionStatus,
  checkImportDataPage,
  checkLoginStatus,
  type ScraperStep,
} from './scraperChecks';
import {
  binsOnPayment,
  confirmBins,
  createPayment,
  fetchAndFillOwner,
  fetchBins,
  getPayment,
  matchBins,
  parseBins,
  sameBins,
  selectFormOptions,
  selectOwnerRepRadio,
} from './dataSubmission';
import { showPageLogBox } from './pageLogBox';
import {
  checkDashboardPage,
  current_payment_queue_index,
  dashboardOpen,
  paymentInterval,
  paymentResults,
  paymentLogs,
  paymentMode,
  paymentOpen,
  paymentRows,
  paymentRunning,
  resetPaymentQueue,
  startPaymentAutomation,
} from './paymentQueue';
import {
  fetchLl97Entries,
  getSpreadsheetEndpoint,
  getTransactionNumber,
  importLl97Spreadsheet,
  savePaymentObject,
  type Ll97Entry,
} from './spreadsheetApi';

interface LoginEntry {
  label: string;
  email: string;
  note?: string;
}

const appName = import.meta.env.WXT_APP_NAME || 'LL97 Extraction & Payments';
const portalUrl = import.meta.env.WXT_DOB_PORTAL_URL || 'https://a810-dobnow.nyc.gov/publish/Index.html#!/';

const setupOpen = ref(true);
const scraperOpen = ref(true);
const isChecking = ref(false);
const copiedEmail = ref<string | null>(null);

// Persists while the side panel stays open; resets automatically when reopened.
const loginConfirmedForSession = ref(false);

const importPageOpen = ref(false);
const importPageDetail = ref('Checking open tabs...');
const uploadingData = ref(false);
const uploadStatus = ref('');
const uploadError = ref('');
const spreadsheetEndpoint = getSpreadsheetEndpoint();

// Import Data: spreadsheet file + entries imported into ll97_entries
const selectedFile = ref<File | null>(null);
const fileInputRef = ref<HTMLInputElement | null>(null);
const ll97Entries = ref<Ll97Entry[]>([]);
const ll97ImportedAt = ref<string | null>(null);
const loadingEntries = ref(false);
const entriesOpen = ref(false);

function onFileSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  selectedFile.value = input.files?.[0] ?? null;
  uploadError.value = '';
  uploadStatus.value = '';
}

/** Import Data step is Ready when a DOB NOW tab shows the Submit Local Law 97 Payment page. */
function syncImportStep() {
  const importStep = steps.value.find((s) => s.id === 'import-data');
  if (!importStep) return;
  const n = ll97Entries.value.length;
  const entriesText =
    n > 0
      ? n + ' entr' + (n === 1 ? 'y' : 'ies') + ' imported' + (ll97ImportedAt.value ? ' on ' + formatDateTime(ll97ImportedAt.value) : '') + '.'
      : 'No entries imported yet.';
  importStep.completed = importPageOpen.value;
  importStep.detail = importPageDetail.value + ' ' + entriesText;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? iso : d.toLocaleString();
}

async function loadEntries() {
  if (!spreadsheetEndpoint || loadingEntries.value) return;
  loadingEntries.value = true;
  try {
    const res = await fetchLl97Entries();
    ll97Entries.value = res.entries;
    ll97ImportedAt.value = res.importedAt;
    syncImportStep();
    // Rows submitted before the panel was reopened can still be paid
    if (!submissionRunning.value && submittedRows.value.length > 0) submissionFinished.value = true;
  } catch (err) {
    uploadError.value = 'Could not load entries: ' + (err instanceof Error ? err.message : String(err));
  } finally {
    loadingEntries.value = false;
  }
}

async function uploadData() {
  if (uploadingData.value || submissionRunning.value || paymentRunning.value || !selectedFile.value) return;
  uploadingData.value = true;
  uploadError.value = '';
  uploadStatus.value = 'Uploading ' + selectedFile.value.name + '...';
  try {
    const res = await importLl97Spreadsheet(selectedFile.value);
    ll97Entries.value = res.entries;
    ll97ImportedAt.value = res.importedAt;
    syncImportStep();
    dataUploaded.value = true;
    submissionMode.value = null;
    current_ll97_payment_data_index.value = 0;
    submissionFinished.value = false;
    resetPaymentQueue();
    createdPaymentIds.clear(); // the rows are new, so the old row ids mean nothing now
    uploadStatus.value = (res.message || 'Imported ' + res.count + ' entries.') + ' (previous entries replaced)';
    selectedFile.value = null;
    if (fileInputRef.value) fileInputRef.value.value = '';
  } catch (err) {
    uploadStatus.value = '';
    uploadError.value = err instanceof Error ? err.message : String(err);
  } finally {
    uploadingData.value = false;
  }
}

// Submit LL97 Payment Data: the log box under the button
interface SubmissionLog {
  id: number;
  time: string;
  message: string;
  /** True once the row this line belongs to is completed. */
  done: boolean;
}
/** Becomes true after a successful Upload Data; enables the submit button. */
const dataUploaded = ref(false);
const submissionOpen = ref(false);
/** True while the loop is working, so a second click can't start it twice. */
const submissionRunning = ref(false);
/** True once a submission run has ended, with or without an error. Turns Payment Queue green. */
const submissionFinished = ref(false);
const submissionLogs = ref<SubmissionLog[]>([]);

/** The steps each imported row goes through, in order. */
type SubmissionMode =
  | 'recognizing_data'
  | 'fetching_misc_data'
  | 'fetching_bbl_data'
  | 'submitted';

/** Step the current row is in; null until the submit button is clicked. */
const submissionMode = ref<SubmissionMode | null>(null);
/** Which row of ll97Entries we are on. 0 = the first row. */
const current_ll97_payment_data_index = ref(0);

/** Row id -> RequestId of the application created for it, so a retry doesn't create a second one. */
const createdPaymentIds = new Map<number, string>();

/** A row is submitted once its saved application holds all of the row's BINs. A new upload clears this. */
function isSubmitted(entry: Ll97Entry): boolean {
  const payment = entry.ll97_payment_object_data;
  if (!payment || String(payment.ApplicantTypeId) !== '2') return false;
  const bins = binsOnPayment(payment);
  return bins.length > 0 && sameBins(bins, parseBins(entry.bins));
}

/** The rows that can be paid: only the submitted ones. */
const submittedRows = computed(() => ll97Entries.value.filter(isSubmitted));

/** Adds one line to the log box. */
function logSubmission(message: string) {
  submissionLogs.value.push({
    id: submissionLogs.value.length + 1,
    time: new Date().toLocaleTimeString(),
    message,
    done: false,
  });
}

// Show the last 3 log lines in the box on the DOB NOW page. Updates run one at a time, so they stay in order.
let pageLogUpdate: Promise<void> = Promise.resolve();
watch(
  submissionLogs,
  () => {
    pageLogUpdate = pageLogUpdate.then(() =>
      showPageLogBox(submissionLogs.value.slice(-3).map(({ message, done }) => ({ message, done })))
    );
  },
  { deep: true }
);

/** Runs when "Submit LL97 Payment Data" is clicked. */
async function submitPaymentData() {
  if (submissionRunning.value || paymentRunning.value) return;
  submissionFinished.value = false;
  submissionLogs.value = [];
  submissionOpen.value = true;
  logSubmission('Initializing');

  submissionMode.value = 'recognizing_data';
  logSubmission('mode: ' + submissionMode.value);

  current_ll97_payment_data_index.value = 0;
  logSubmission('current_ll97_payment_data_index: ' + current_ll97_payment_data_index.value);

  submissionRunning.value = true;
  try {
    await runSubmissionLoop();
  } finally {
    submissionRunning.value = false;
    submissionFinished.value = true;
  }
}

/** Works through the imported rows. Each pass runs the step named by submissionMode for the current row. */
async function runSubmissionLoop() {
  while (current_ll97_payment_data_index.value < ll97Entries.value.length) {
    const entry = ll97Entries.value[current_ll97_payment_data_index.value]!;

    switch (submissionMode.value) {
      case 'recognizing_data':
        if (isSubmitted(entry)) {
          submissionMode.value = 'submitted'; // done in an earlier run: nothing to send
          break;
        }
        logSubmission('Fetching misc. data for ' + entry.owner_email);
        submissionMode.value = 'fetching_misc_data';
        break;

      case 'fetching_misc_data': {
        if (entry.ll97_payment_object_data) {
          logSubmission('Already created as ' + entry.ll97_payment_object_data.Name + '. Not creating another.');
          submissionMode.value = 'fetching_bbl_data';
          break;
        }

        const radio = await selectOwnerRepRadio();
        if (!radio.ok) {
          logSubmission("Could not select Owner's Representative: " + radio.error);
          return;
        }
        logSubmission("Selected Owner's Representative");

        const owner = await fetchAndFillOwner(entry.owner_email);
        if (!owner.ok) {
          logSubmission('Could not fetch owner information: ' + owner.error);
          return;
        }
        logSubmission('Owner information fetched for ' + entry.owner_email);
        logSubmission('Filled: ' + owner.filled.join(', '));
        if (owner.empty.length > 0) logSubmission('Left empty: ' + owner.empty.join(', '));

        const options = await selectFormOptions(entry.owner_type);
        for (const line of options.selected) logSubmission('Selected ' + line);
        if (!options.ok) {
          logSubmission('Could not finish the form options: ' + options.error);
          return;
        }

        // 1st request: create the application (skipped if an earlier try already did)
        let requestId = createdPaymentIds.get(entry.id);
        if (!requestId) {
          logSubmission('Creating the application...');
          const created = await createPayment(entry.owner_email);
          if (!created.ok) {
            logSubmission('Could not create the application: ' + created.error);
            return;
          }
          requestId = created.requestId;
          createdPaymentIds.set(entry.id, requestId);
        }
        logSubmission('Application created. RequestId: ' + requestId);

        // 2nd request: read the application back
        const fetched = await getPayment(requestId);
        if (!fetched.ok) {
          logSubmission('Could not fetch the application: ' + fetched.error);
          return;
        }
        logSubmission('Application fetched: ' + fetched.payment.Name);

        // Keep the "LL..." number on the current row, for later steps
        entry.transaction_number = getTransactionNumber(fetched.payment);
        logSubmission('transaction_number: ' + (entry.transaction_number ?? 'not found'));

        // Save it in ll97_entries.ll97_payment_object_data
        try {
          const saved = await savePaymentObject(entry.id, fetched.payment);
          ll97Entries.value[current_ll97_payment_data_index.value] = saved;
          logSubmission('Saved to the database. LocalLaw97PaymentId: ' + fetched.payment.LocalLaw97PaymentId);
        } catch (err) {
          logSubmission('Could not save to the database: ' + (err instanceof Error ? err.message : String(err)));
          return;
        }
        submissionMode.value = 'fetching_bbl_data';
        break;
      }

      case 'fetching_bbl_data': {
        const paymentId = entry.ll97_payment_object_data!.LocalLaw97PaymentId;
        const wantedBins = parseBins(entry.bins);
        logSubmission('Fetching BBL data for ' + entry.bbl);

        // Read the application as it is in DOB NOW right now
        const current = await getPayment(paymentId);
        if (!current.ok) {
          logSubmission('Could not fetch the application: ' + current.error);
          return;
        }

        // 2 = Owner's Representative. Applications created before this was corrected were filed as Owner (1).
        if (String(current.payment.ApplicantTypeId) !== '2') {
          logSubmission('Stopped: ' + current.payment.Name + ' was filed as ' + current.payment.ApplicantTypeName + ", not Owner's Representative.");
          return;
        }

        const existingBins = binsOnPayment(current.payment);
        if (existingBins.length > 0 && !sameBins(existingBins, wantedBins)) {
          logSubmission('Stopped: the application already has other BINs: ' + existingBins.join(', '));
          return;
        }

        if (existingBins.length > 0) {
          logSubmission('BINs are already on the application.');
        } else {
          // 1st request: every BIN under the BBL
          const found = await fetchBins(
            entry.bbl,
            String(current.payment.ArticleUnderLL97Id),
            String(current.payment.LL97ReportYear)
          );
          if (!found.ok) {
            logSubmission('Could not fetch the BINs: ' + found.error);
            return;
          }
          logSubmission('BINs under this BBL: ' + found.bins.map((bin) => bin.Bin).join(', '));

          // Cross-reference them with the row's BINs
          const { matched, missing, unused } = matchBins(wantedBins, entry.bbl, found.bins);
          if (unused.length > 0) logSubmission('Not in the spreadsheet, left out: ' + unused.join(', '));
          if (missing.length > 0 || matched.length === 0) {
            logSubmission('Stopped: not found or not valid for LL97: ' + (missing.join(', ') || 'no BINs in this row'));
            return;
          }

          // 2nd request: put the matched BINs on the application
          const confirmed = await confirmBins(current.payment, matched);
          if (!confirmed.ok) {
            logSubmission('Could not confirm the BINs: ' + confirmed.error);
            return;
          }
          logSubmission('BINs confirmed: ' + matched.map((bin) => bin.Bin).join(', '));
        }

        // Read it back to check the BINs, then save it
        const updated = await getPayment(paymentId);
        if (!updated.ok) {
          logSubmission('Could not fetch the updated application: ' + updated.error);
          return;
        }
        if (!sameBins(binsOnPayment(updated.payment), wantedBins)) {
          logSubmission('Stopped: DOB NOW now lists these BINs: ' + (binsOnPayment(updated.payment).join(', ') || 'none'));
          return;
        }
        logSubmission('Total fee: $' + updated.payment.TotalFee);
        try {
          ll97Entries.value[current_ll97_payment_data_index.value] = await savePaymentObject(entry.id, updated.payment);
          logSubmission('Updated application saved to the database.');
        } catch (err) {
          logSubmission('Could not save to the database: ' + (err instanceof Error ? err.message : String(err)));
          return;
        }
        submissionMode.value = 'submitted';
        break;
      }

      case 'submitted': {
        const index = current_ll97_payment_data_index.value;
        const total = ll97Entries.value.length;
        logSubmission('mode: ' + submissionMode.value);
        logSubmission('Row ' + (index + 1) + ' of ' + total + ' submitted: ' + (entry.transaction_number ?? 'no transaction number'));
        for (const log of submissionLogs.value) log.done = true; // row completed: green and bold in the page box

        if (index >= total - 1) {
          logSubmission('All rows have been submitted.');
          return;
        }
        // Next row, from the first step
        current_ll97_payment_data_index.value = index + 1;
        submissionMode.value = 'recognizing_data';
        logSubmission('current_ll97_payment_data_index: ' + current_ll97_payment_data_index.value);
        break;
      }

      default:
        return; // no mode set
    }
  }
}

const parsed = computed<{ items: LoginEntry[]; error: string | null }>(() => {
  const raw = import.meta.env.WXT_DOB_LOGINS;
  if (!raw) {
    return { items: [], error: null };
  }
  try {
    const data = JSON.parse(raw);
    if (!Array.isArray(data)) {
      return { items: [], error: 'WXT_DOB_LOGINS must be a JSON array.' };
    }
    return { items: data, error: null };
  } catch {
    return { items: [], error: 'Could not parse WXT_DOB_LOGINS in .env. Check that it is valid single-line JSON.' };
  }
});

const steps = ref<ScraperStep[]>([
  {
    id: 'login-check',
    title: 'Login Check',
    description: 'Confirms DOB NOW dashboard is open and signed in.',
    completed: false,
    detail: 'Checking open tabs...',
    okLabel: 'Logged In',
    pendingLabel: 'Not Logged In',
  },
  {
    id: 'data-extraction',
    title: 'Payment Page Load',
    description: 'From the DOB NOW: Safety dropdown, open Energy -> Local Law (97/88) Filing Fee Payments.',
    completed: false,
    detail: 'Checking open tabs...',
    okLabel: 'Ready',
    pendingLabel: 'Not Ready',
  },
  {
    id: 'import-data',
    title: 'Import Data',
    description: 'Open Submit Local Law 97 Payment in DOB NOW, then upload the LL97 import spreadsheet. Each upload replaces all previous entries.',
    completed: false,
    detail: 'Checking open tabs...',
    okLabel: 'Ready',
    pendingLabel: 'Not Ready',
  },
  {
    id: 'payment-queue',
    title: 'Payment Queue',
    description: '',
    completed: false,
    detail: '',
    okLabel: 'Ready',
    pendingLabel: 'Pending',
  },
]);

// Payment Queue card: green once the submission has ended
watchEffect(() => {
  const step = steps.value.find((s) => s.id === 'payment-queue');
  if (!step) return;
  step.completed = submissionFinished.value && !submissionRunning.value;
  if (submissionRunning.value) {
    step.detail = 'Waiting for the LL97 payment data to be submitted.';
  } else if (!submissionFinished.value) {
    step.detail = 'Submit the LL97 payment data first.';
  } else {
    step.detail =
      submittedRows.value.length + ' of ' + ll97Entries.value.length + ' rows submitted and ready to pay.' +
      (dashboardOpen.value ? '' : ' Open the Local Law Payments dashboard page to start.');
  }
});

async function runChecks() {
  if (isChecking.value) return;
  isChecking.value = true;
  try {
    const [loginResult, extractionResult] = await Promise.all([
      checkLoginStatus(),
      checkDataExtractionStatus(),
    ]);

    await checkDashboardPage();

    const importResult = await checkImportDataPage();
    importPageOpen.value = importResult.completed;
    importPageDetail.value = importResult.detail;
    syncImportStep();

    // Rule: if Payment Page Load is good, Login Check is also good
    if (loginResult.completed || extractionResult.completed) {
      loginConfirmedForSession.value = true;
    }

    const loginStep = steps.value.find((s) => s.id === 'login-check');
    if (loginStep) {
      if (loginConfirmedForSession.value) {
        loginStep.completed = true;
        if (loginResult.completed) {
          loginStep.detail = loginResult.detail;
        } else if (extractionResult.completed) {
          loginStep.detail = 'Login confirmed via active Local Law Payments session.';
        } else {
          loginStep.detail = 'Login confirmed for this session (DOB NOW dashboard tab closed).';
        }
      } else {
        loginStep.completed = false;
        loginStep.detail = loginResult.detail;
      }
    }

    const extractionStep = steps.value.find((s) => s.id === 'data-extraction');
    if (extractionStep) {
      extractionStep.completed = extractionResult.completed;
      extractionStep.detail = extractionResult.detail;
    }
  } finally {
    isChecking.value = false;
  }
}

async function handleStepAction(step: ScraperStep) {
  if (step.actionUrl) {
    await browser.tabs.create({ url: step.actionUrl });
  }
}

async function copyEmail(email: string) {
  try {
    await navigator.clipboard.writeText(email);
    copiedEmail.value = email;
    setTimeout(() => {
      if (copiedEmail.value === email) copiedEmail.value = null;
    }, 1500);
  } catch {
    copiedEmail.value = null;
  }
}

// Console debugging. Right-click the side panel -> Inspect -> Console, then type:
//   ll97      plain snapshot of every value below, taken at that moment
//   ll97Refs  the live refs, e.g. ll97Refs.setupOpen.value = false
const consoleRefs = {
  // Import Data
  ll97Entries,
  ll97ImportedAt,
  selectedFile,
  importPageOpen,
  importPageDetail,
  uploadingData,
  uploadStatus,
  uploadError,
  loadingEntries,
  entriesOpen,
  dataUploaded,
  submissionOpen,
  submissionRunning,
  submissionFinished,
  submissionLogs,
  submissionMode,
  current_ll97_payment_data_index,
  // Payment Queue
  dashboardOpen,
  paymentInterval,
  paymentOpen,
  paymentRunning,
  paymentLogs,
  paymentMode,
  paymentRows,
  paymentResults,
  current_payment_queue_index,
  // Steps and login
  steps,
  isChecking,
  loginConfirmedForSession,
  parsed,
  copiedEmail,
  setupOpen,
  scraperOpen,
};

function consoleSnapshot() {
  const values = Object.fromEntries(Object.entries(consoleRefs).map(([name, r]) => [name, r.value]));
  return {
    appName,
    portalUrl,
    spreadsheetEndpoint,
    // Plain copy, so the console shows normal objects instead of Vue proxies.
    ...JSON.parse(JSON.stringify(values)),
    // A File turns into {} in JSON, so show its name.
    selectedFile: selectedFile.value?.name ?? null,
  };
}

Object.defineProperty(window, 'll97', { configurable: true, get: consoleSnapshot });
Object.defineProperty(window, 'll97Refs', { configurable: true, value: consoleRefs });

let pollTimer: number | undefined;

const handleTabEvent = () => {
  void runChecks();
};

onMounted(() => {
  document.title = appName;
  void runChecks();
  void loadEntries();
  browser.tabs.onUpdated.addListener(handleTabEvent);
  browser.tabs.onActivated.addListener(handleTabEvent);
  browser.tabs.onRemoved.addListener(handleTabEvent);
  pollTimer = window.setInterval(() => {
    void runChecks();
  }, 1000);
});

onUnmounted(() => {
  browser.tabs.onUpdated.removeListener(handleTabEvent);
  browser.tabs.onActivated.removeListener(handleTabEvent);
  browser.tabs.onRemoved.removeListener(handleTabEvent);
  if (pollTimer !== undefined) window.clearInterval(pollTimer);
});
</script>

<template>
  <div class="min-h-screen bg-slate-950 text-slate-100 p-4 flex flex-col gap-3">
    <header class="flex items-center justify-between border-b border-slate-800 pb-3">
      <div>
        <h1 class="text-base font-semibold tracking-tight text-white">{{ appName }}</h1>
        <p class="text-xs text-slate-400">Local DOB NOW Assistant</p>
      </div>
      <span class="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300 border border-emerald-500/30">
        Local
      </span>
    </header>

    <!-- Collapsible: Setup -->
    <section class="rounded-xl border border-slate-800 bg-slate-900/60 overflow-hidden">
      <button
        type="button"
        @click="setupOpen = !setupOpen"
        class="w-full flex items-center justify-between px-3.5 py-2.5 text-left hover:bg-slate-800/60 transition-colors cursor-pointer"
      >
        <span class="text-xs font-semibold uppercase tracking-wider text-slate-200">Setup</span>
        <svg
          class="w-5 h-5 text-slate-300 transition-transform duration-150 shrink-0"
          :class="setupOpen ? 'rotate-180' : ''"
          viewBox="0 0 20 20"
          fill="currentColor"
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.168l3.71-3.938a.75.75 0 1 1 1.08 1.04l-4.25 4.5a.75.75 0 0 1-1.08 0l-4.25-4.5a.75.75 0 0 1 .02-1.06Z"
            clip-rule="evenodd"
          />
        </svg>
      </button>

      <div v-show="setupOpen" class="border-t border-slate-800 p-3.5 flex flex-col gap-4">
        <!-- Portal box -->
        <div class="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
          <p class="text-[11px] font-medium uppercase tracking-wider text-slate-400 mb-2">Portal</p>
          <a
            :href="portalUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="flex items-center justify-between gap-2 rounded-lg bg-sky-600 hover:bg-sky-500 active:bg-sky-700 transition-colors px-3 py-2 text-sm font-medium text-white no-underline"
          >
            <span>Open DOB NOW Public Portal</span>
            <span aria-hidden="true">&#8599;</span>
          </a>
          <p class="mt-2 text-[11px] text-slate-400 break-all">{{ portalUrl }}</p>
        </div>

        <!-- Logins box -->
        <div class="flex flex-col gap-2">
          <div class="flex items-center justify-between">
            <h2 class="text-[11px] font-medium uppercase tracking-wider text-slate-400">Logins (.env)</h2>
            <span class="text-xs text-slate-500">{{ parsed.items.length }} configured</span>
          </div>

          <div
            v-if="parsed.error"
            class="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-200"
          >
            {{ parsed.error }}
          </div>

          <div
            v-else-if="parsed.items.length === 0"
            class="rounded-lg border border-slate-800 bg-slate-950/50 p-2.5 text-xs text-slate-400"
          >
            No logins found. Add entries to WXT_DOB_LOGINS in your .env file and restart npm run dev.
          </div>

          <ul v-else class="flex flex-col gap-2 list-none p-0 m-0">
            <li
              v-for="(item, idx) in parsed.items"
              :key="idx"
              class="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5 flex flex-col gap-1"
            >
              <div class="flex items-start justify-between gap-2">
                <div class="min-w-0">
                  <p class="text-sm font-medium text-white truncate">{{ item.label }}</p>
                  <p class="text-xs text-sky-300 break-all">{{ item.email }}</p>
                </div>
                <button
                  type="button"
                  @click="copyEmail(item.email)"
                  class="shrink-0 rounded-md border border-slate-700 bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-xs font-medium text-slate-200 cursor-pointer transition-colors"
                >
                  {{ copiedEmail === item.email ? 'Copied' : 'Copy' }}
                </button>
              </div>
              <p v-if="item.note" class="text-[11px] text-slate-400">{{ item.note }}</p>
            </li>
          </ul>
        </div>
      </div>
    </section>

    <!-- Collapsible: PAYMENT AUTOMATION STATUS -->
    <section class="rounded-xl border border-slate-800 bg-slate-900/60 overflow-hidden">
      <div class="flex items-center justify-between px-3.5 py-2.5 hover:bg-slate-800/60 transition-colors">
        <button
          type="button"
          @click="scraperOpen = !scraperOpen"
          class="flex-1 flex items-center gap-2 text-left cursor-pointer"
        >
          <span class="text-xs font-semibold uppercase tracking-wider text-slate-200">PAYMENT AUTOMATION STATUS</span>
        </button>
        <div class="flex items-center gap-2">
          <button
            type="button"
            @click.stop="runChecks"
            class="rounded-md border border-slate-700 bg-slate-800 hover:bg-slate-700 px-2 py-0.5 text-[11px] font-medium text-slate-300 cursor-pointer transition-colors"
          >
            {{ isChecking ? 'Checking...' : 'Refresh' }}
          </button>
          <button
            type="button"
            @click="scraperOpen = !scraperOpen"
            class="text-slate-300 cursor-pointer flex items-center"
            aria-label="Toggle Payment Automation Status"
          >
            <svg
              class="w-5 h-5 transition-transform duration-150 shrink-0"
              :class="scraperOpen ? 'rotate-180' : ''"
              viewBox="0 0 20 20"
              fill="currentColor"
              aria-hidden="true"
            >
              <path
                fill-rule="evenodd"
                d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.168l3.71-3.938a.75.75 0 1 1 1.08 1.04l-4.25 4.5a.75.75 0 0 1-1.08 0l-4.25-4.5a.75.75 0 0 1 .02-1.06Z"
                clip-rule="evenodd"
              />
            </svg>
          </button>
        </div>
      </div>

      <div v-show="scraperOpen" class="border-t border-slate-800 p-3.5 flex flex-col gap-3">
        <div class="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          DOB NOW pages can get stuck in a refresh loop—stop or reload the tab until it settles.
        </div>

        <ol class="relative border-l border-slate-700 ml-2.5 flex flex-col gap-4 list-none p-0 m-0">
          <li v-for="step in steps" :key="step.id" class="pl-5 relative">
            <span
              class="absolute -left-[6.5px] top-[18px] h-3 w-3 rounded-full border-2 border-slate-950"
              :class="step.completed ? 'bg-emerald-500' : 'bg-rose-500'"
            />
            <div class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div class="flex items-center justify-between gap-2">
                <h3 class="text-sm font-medium text-white m-0">{{ step.title }}</h3>
                <button
                  type="button"
                  @click="runChecks"
                  class="shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold text-white cursor-pointer transition-colors"
                  :class="step.completed ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-rose-600 hover:bg-rose-500'"
                >
                  {{ step.completed ? step.okLabel : step.pendingLabel }}
                </button>
              </div>
              <p v-if="step.detail" class="mt-1 text-xs text-slate-400">{{ step.detail }}</p>

              <!-- Import Data: choose the .xlsx, Upload Data (needs the Submit Local Law 97 Payment page), list of entries -->
              <div v-if="step.id === 'import-data'" class="mt-3 flex flex-col gap-2">
                <label
                  class="flex items-center gap-2 rounded-lg border border-dashed border-slate-700 bg-slate-900/60 px-2.5 py-1.5 text-[11px] text-slate-300 cursor-pointer hover:border-slate-500 transition-colors"
                >
                  <input
                    ref="fileInputRef"
                    type="file"
                    accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    class="hidden"
                    :disabled="uploadingData"
                    @change="onFileSelected"
                  />
                  <span class="shrink-0 rounded border border-slate-600 bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium">
                    Choose .xlsx
                  </span>
                  <span class="truncate" :class="selectedFile ? 'text-white' : 'text-slate-500'">
                    {{ selectedFile ? selectedFile.name : 'No spreadsheet selected' }}
                  </span>
                </label>
                <button
                  type="button"
                  :disabled="!importPageOpen || uploadingData || submissionRunning || paymentRunning || !selectedFile"
                  @click="uploadData"
                  class="rounded-lg px-3 py-1.5 text-xs font-semibold text-white transition-colors disabled:cursor-not-allowed"
                  :class="
                    importPageOpen && selectedFile
                      ? 'bg-emerald-600 hover:bg-emerald-500 cursor-pointer disabled:opacity-60'
                      : 'bg-slate-700 opacity-60'
                  "
                >
                  {{ uploadingData ? 'Uploading...' : 'Upload Data' }}
                </button>

                <!-- Disabled until Upload Data succeeds -->
                <button
                  type="button"
                  :disabled="!dataUploaded || uploadingData || submissionRunning || paymentRunning"
                  @click="submitPaymentData"
                  class="rounded-lg px-3 py-1.5 text-xs font-semibold text-white transition-colors disabled:cursor-not-allowed"
                  :class="dataUploaded ? 'bg-sky-600 hover:bg-sky-500 cursor-pointer disabled:opacity-60' : 'bg-slate-700 opacity-60'"
                >
                  Submit LL97 Payment Data
                </button>

                <!-- Log box: one line per logSubmission() call -->
                <div
                  v-if="submissionOpen"
                  class="h-[240px] overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-300"
                >
                  <div v-for="log in submissionLogs" :key="log.id">
                    <span class="text-slate-500 mr-1.5">{{ log.time }}</span>{{ log.message }}
                  </div>
                </div>

                <p v-if="!spreadsheetEndpoint" class="text-[11px] text-amber-300 m-0">
                  SPREADSHEET_ENDPOINT is not set in .env.
                </p>
                <p v-if="uploadStatus" class="text-[11px] text-emerald-300 m-0">{{ uploadStatus }}</p>
                <p v-if="uploadError" class="text-[11px] text-rose-400 m-0">{{ uploadError }}</p>

                <!-- Entries currently in ll97_entries (from the last spreadsheet import) -->
                <div class="rounded-lg border border-slate-800 bg-slate-950 overflow-hidden">
                  <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 border-b border-slate-800">
                    <button
                      type="button"
                      @click="entriesOpen = !entriesOpen"
                      :aria-expanded="entriesOpen"
                      class="flex-1 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-300 cursor-pointer"
                    >
                      <span class="inline-block mr-1 text-slate-500 transition-transform" :class="entriesOpen ? 'rotate-90' : ''" aria-hidden="true">&#9656;</span>
                      Imported Entries ({{ ll97Entries.length }})
                      <span v-if="ll97ImportedAt" class="ml-1 normal-case tracking-normal font-normal text-slate-500">
                        &middot; {{ formatDateTime(ll97ImportedAt) }}
                      </span>
                    </button>
                    <button
                      type="button"
                      :disabled="loadingEntries || !spreadsheetEndpoint"
                      @click="loadEntries"
                      class="shrink-0 rounded border border-slate-700 bg-slate-800 hover:bg-slate-700 px-1.5 py-0.5 text-[10px] text-slate-300 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {{ loadingEntries ? 'Loading...' : 'Reload' }}
                    </button>
                  </div>
                  <div v-show="entriesOpen">
                    <p v-if="ll97Entries.length === 0" class="m-0 px-2.5 py-2 text-[11px] text-slate-500">
                      No entries yet. Choose the import spreadsheet and click Upload Data.
                    </p>
                    <ol v-else class="max-h-[320px] overflow-y-auto list-none m-0 p-0 divide-y divide-slate-800">
                      <li v-for="(entry, i) in ll97Entries" :key="entry.id" class="px-2.5 py-2 flex flex-col gap-0.5">
                        <div class="flex items-start justify-between gap-2">
                          <p class="m-0 text-xs font-medium text-white">
                            <span class="text-slate-500 mr-1">{{ i + 1 }}.</span>{{ entry.address || '(no address)' }}
                          </p>
                          <span class="shrink-0 text-[10px] text-slate-400">{{ entry.calendar_year }}</span>
                        </div>
                        <p class="m-0 text-[11px] text-slate-300">
                          <span class="text-slate-500">BBL</span> {{ entry.bbl }}
                          <span class="text-slate-500 ml-2">BINS</span> <span class="font-mono">{{ entry.bins }}</span>
                        </p>
                        <p class="m-0 text-[11px] text-slate-400 truncate">
                          {{ entry.owner_type }} &middot; <span class="text-sky-300">{{ entry.owner_email }}</span>
                        </p>
                        <div class="mt-0.5 flex items-center justify-between gap-2 text-[11px]">
                          <span class="text-slate-300">
                            <span class="text-slate-500">Transaction</span>
                            <span class="font-mono ml-1">{{ entry.transaction_number ?? '—' }}</span>
                          </span>
                          <span
                            v-if="paymentResults[entry.transaction_number ?? '']"
                            class="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold text-white"
                            :class="paymentResults[entry.transaction_number ?? '']?.startsWith('Paid') ? 'bg-sky-600' : 'bg-rose-600'"
                          >
                            {{ paymentResults[entry.transaction_number ?? ''] }}
                          </span>
                          <span
                            v-else
                            class="shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                            :class="isSubmitted(entry) ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-400'"
                          >
                            {{ isSubmitted(entry) ? 'Submitted' : 'Not submitted' }}
                          </span>
                        </div>
                      </li>
                    </ol>
                  </div>
                </div>
              </div>

              <!-- Payment Queue: the steps are in paymentQueue.ts -->
              <div v-if="step.id === 'payment-queue'" class="mt-3 flex flex-col gap-2">
                <!-- Wait before each step. Can be changed while running; applies from the next step -->
                <label class="flex items-center justify-between gap-2 text-xs text-slate-300">
                  <span>Wait before each step (seconds)</span>
                  <input
                    v-model="paymentInterval"
                    type="number"
                    min="0"
                    step="1"
                    class="w-16 rounded-md border border-slate-700 bg-slate-900 px-2 py-1 text-right text-xs text-white"
                  />
                </label>

                <!-- Enabled only on the dashboard page, once there are submitted rows -->
                <button
                  type="button"
                  :disabled="!step.completed || !dashboardOpen || submittedRows.length === 0 || paymentRunning || uploadingData"
                  @click="startPaymentAutomation(submittedRows)"
                  class="rounded-lg bg-emerald-600 hover:bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer transition-colors disabled:bg-slate-700 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {{ paymentRunning ? 'Running...' : 'Start Payment Automation' }}
                </button>

                <!-- Log box: one line per logPayment() call -->
                <div
                  v-if="paymentOpen"
                  class="h-[240px] overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-300"
                >
                  <div v-for="log in paymentLogs" :key="log.id">
                    <span class="text-slate-500 mr-1.5">{{ log.time }}</span>{{ log.message }}
                  </div>
                </div>
              </div>

              <button
                v-if="step.actionUrl"
                type="button"
                @click="handleStepAction(step)"
                class="mt-2.5 inline-flex items-center gap-1.5 rounded-md bg-sky-600 hover:bg-sky-500 active:bg-sky-700 transition-colors px-2.5 py-1.5 text-xs font-medium text-white cursor-pointer"
              >
                <span>{{ step.actionLabel || 'Open Link' }}</span>
                <span aria-hidden="true">&#8599;</span>
              </button>
            </div>
          </li>
        </ol>
      </div>
    </section>
  </div>
</template>
