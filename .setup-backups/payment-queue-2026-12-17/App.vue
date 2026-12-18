<script lang="ts" setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { browser } from 'wxt/browser';
import {
  checkAutoPaymentStatus,
  checkDataExtractionStatus,
  checkImportDataPage,
  checkLoginStatus,
  filterPaymentStatusDue,
  readDueItemsTotal,
  type ScraperStep,
} from './scraperChecks';
import { clearDebugPanels, runPaymentQueue } from './paymentQueueRunner';
import { playFailureSound, playSuccessSound } from './soundEffects';
import {
  fetchLl97Entries,
  getSpreadsheetEndpoint,
  importLl97Spreadsheet,
  type Ll97Entry,
} from './spreadsheetApi';

interface LoginEntry {
  label: string;
  email: string;
  note?: string;
}

interface PaymentQueueItem {
  index: number;
  transactionNumber: string;
  status: 'pending' | 'processing' | 'succeeded' | 'failed';
  detail: string;
}

interface QueueLogEntry {
  id: number;
  checkedCount: number;
  totalCount: number;
  transactionNumber?: string;
  prefix: string;
  suffix: string;
  level: 'info' | 'success' | 'error';
}

const appName = import.meta.env.WXT_APP_NAME || 'LL97 Extraction & Payments';
const portalUrl = import.meta.env.WXT_DOB_PORTAL_URL || 'https://a810-dobnow.nyc.gov/publish/Index.html#!/';

const setupOpen = ref(true);
const scraperOpen = ref(true);
const isChecking = ref(false);
const copiedEmail = ref<string | null>(null);

// Persists while the side panel stays open; resets automatically when reopened.
const loginConfirmedForSession = ref(false);
const paymentStatusFilterApplied = ref(false);

// Step 4: Payment Queue state
const totalDueItems = ref<number>(0);
const currentCycleIndex = ref<number>(1);
const queueItems = ref<PaymentQueueItem[]>([]);
const queueLogs = ref<QueueLogEntry[]>([]);
const doNotSkipFailed = ref(false);
const playSounds = ref(true);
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
const entriesOpen = ref(true);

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
  } catch (err) {
    uploadError.value = 'Could not load entries: ' + (err instanceof Error ? err.message : String(err));
  } finally {
    loadingEntries.value = false;
  }
}

async function uploadData() {
  if (uploadingData.value || !selectedFile.value) return;
  uploadingData.value = true;
  uploadError.value = '';
  uploadStatus.value = 'Uploading ' + selectedFile.value.name + '...';
  try {
    const res = await importLl97Spreadsheet(selectedFile.value);
    ll97Entries.value = res.entries;
    ll97ImportedAt.value = res.importedAt;
    syncImportStep();
    entriesOpen.value = true;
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

const showDebugMode = ref(false);
watch(showDebugMode, (on) => {
  if (!on) void clearDebugPanels();
});
const queueRunning = ref(false);
const queueStopRequested = ref(false);
const logBoxRef = ref<HTMLElement | null>(null);
let logSeq = 0;

const completedQueueCount = computed(
  () => queueItems.value.filter((item) => item.status === 'succeeded' || item.status === 'failed').length
);

const queueProgressPercent = computed(() => {
  if (totalDueItems.value <= 0) return 0;
  return Math.min(100, Math.round((completedQueueCount.value / totalDueItems.value) * 100));
});

function appendQueueLog(
  prefix: string,
  transactionNumber: string | undefined,
  suffix: string,
  level: 'info' | 'success' | 'error' = 'info'
) {
  logSeq += 1;
  queueLogs.value.push({
    id: logSeq,
    checkedCount: currentCycleIndex.value,
    totalCount: totalDueItems.value,
    transactionNumber,
    prefix,
    suffix,
    level,
  });
  void nextTick(() => {
    if (logBoxRef.value) {
      logBoxRef.value.scrollTop = logBoxRef.value.scrollHeight;
    }
  });
}

async function startPaymentQueue() {
  if (queueRunning.value || totalDueItems.value <= 0) return;
  queueRunning.value = true;
  queueStopRequested.value = false;
  currentCycleIndex.value = 1;
  try {
    await runPaymentQueue({
      getTotalCount: () => totalDueItems.value,
      getCheckedCount: () => completedQueueCount.value,
      shouldStop: () => queueStopRequested.value,
      getDoNotSkipFailed: () => doNotSkipFailed.value,
      isDebugMode: () => showDebugMode.value,
      onLog: (prefix, tx, suffix, level = 'info') => {
        appendQueueLog(prefix, tx, suffix, level);
      },
      onCycleStart: (cycleNumber) => {
        currentCycleIndex.value = cycleNumber;
      },
      onItemResult: (transactionNumber, status, detail) => {
        queueItems.value.push({
          index: queueItems.value.length + 1,
          transactionNumber,
          status,
          detail,
        });
      },
      onSound: (kind) => {
        if (!playSounds.value) return;
        if (kind === 'success') playSuccessSound();
        else playFailureSound();
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendQueueLog('Queue error: ' + msg, undefined, '', 'error');
  } finally {
    queueRunning.value = false;
  }
}

function stopPaymentQueue() {
  queueStopRequested.value = true;
  appendQueueLog('Stop requested by user. Finishing current wait...', undefined, '', 'info');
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
    id: 'auto-payment-process',
    title: 'Auto-Payment Process',
    description: 'Triggers once Payment Page Load completes and a table cell contains Due or Paid.',
    completed: false,
    detail: 'Waiting for Payment Page Load to complete.',
    okLabel: 'Ready',
    pendingLabel: 'Pending',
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
    description: 'Processes Due items one by one and logs each action.',
    completed: false,
    detail: 'Waiting for Due items tally...',
    okLabel: 'Ready',
    pendingLabel: 'Waiting',
  },
]);

async function runChecks() {
  if (isChecking.value) return;
  isChecking.value = true;
  try {
    const [loginResult, extractionResult] = await Promise.all([
      checkLoginStatus(),
      checkDataExtractionStatus(),
    ]);

    const autoPaymentResult = await checkAutoPaymentStatus(extractionResult.completed);

    const importResult = await checkImportDataPage();
    importPageOpen.value = importResult.completed;
    importPageDetail.value = importResult.detail;
    syncImportStep();

    // Rule: if Payment Page Load or Auto-Payment Process is good, Login Check is also good
    if (loginResult.completed || extractionResult.completed || autoPaymentResult.completed) {
      loginConfirmedForSession.value = true;
    }

    const loginStep = steps.value.find((s) => s.id === 'login-check');
    if (loginStep) {
      if (loginConfirmedForSession.value) {
        loginStep.completed = true;
        if (loginResult.completed) {
          loginStep.detail = loginResult.detail;
        } else if (extractionResult.completed || autoPaymentResult.completed) {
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

    const autoPaymentStep = steps.value.find((s) => s.id === 'auto-payment-process');
    if (autoPaymentStep) {
      autoPaymentStep.completed = autoPaymentResult.completed;
      if (autoPaymentResult.completed) {
        if (!paymentStatusFilterApplied.value) {
          const filterResult = await filterPaymentStatusDue();
          if (filterResult.applied) {
            paymentStatusFilterApplied.value = true;
          }
          autoPaymentStep.detail = filterResult.detail;
        } else {
          autoPaymentStep.detail = 'Payment Status filtered to "Due".';
        }

        const totalRes = await readDueItemsTotal();
        if (totalRes.total !== null) {
          totalDueItems.value = totalRes.total;
          const queueStep = steps.value.find((s) => s.id === 'payment-queue');
          if (queueStep) {
            queueStep.completed = totalRes.total > 0;
            queueStep.detail = `Found ${totalRes.total} Due item${totalRes.total === 1 ? '' : 's'} (${totalRes.rawText}).`;
          }
        }
      } else {
        paymentStatusFilterApplied.value = false;
        autoPaymentStep.detail = autoPaymentResult.detail;
      }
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
//   ll97Refs  the live refs, e.g. ll97Refs.showDebugMode.value = true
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
  // Steps and login
  steps,
  isChecking,
  loginConfirmedForSession,
  paymentStatusFilterApplied,
  parsed,
  copiedEmail,
  setupOpen,
  scraperOpen,
  // Payment Queue
  totalDueItems,
  currentCycleIndex,
  queueItems,
  queueLogs,
  queueRunning,
  queueStopRequested,
  completedQueueCount,
  queueProgressPercent,
  doNotSkipFailed,
  playSounds,
  showDebugMode,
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
  }, 3000);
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
                  :disabled="!importPageOpen || uploadingData || !selectedFile"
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
                      class="flex-1 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-300 cursor-pointer"
                    >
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
                      </li>
                    </ol>
                  </div>
                </div>
              </div>

              <!-- Step 4: Payment Queue Controls, Progress Bar & 400px Console -->
              <div v-if="step.id === 'payment-queue'" class="mt-3 flex flex-col gap-3">
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    :disabled="queueRunning || totalDueItems <= 0"
                    @click="startPaymentQueue"
                    class="flex-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed px-3 py-1.5 text-xs font-semibold text-white cursor-pointer transition-colors"
                  >
                    {{ queueRunning ? 'Running Queue...' : 'Start Payment Queue' }}
                  </button>
                  <button
                    v-if="queueRunning"
                    type="button"
                    @click="stopPaymentQueue"
                    class="rounded-lg bg-rose-600 hover:bg-rose-500 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer transition-colors"
                  >
                    Stop
                  </button>
                </div>

                <div>
                  <div class="flex items-center justify-between text-[11px] text-slate-300 mb-1">
                    <span>Progress: {{ completedQueueCount }} / {{ totalDueItems }}</span>
                    <span class="font-semibold">{{ queueProgressPercent }}%</span>
                  </div>
                  <div class="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      class="h-full bg-emerald-500 transition-all duration-300"
                      :style="{ width: queueProgressPercent + '%' }"
                    />
                  </div>
                </div>

                <div
                  ref="logBoxRef"
                  class="h-[400px] overflow-y-auto rounded-lg border border-slate-800 bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-300 flex flex-col gap-1"
                >
                  <div v-if="queueLogs.length === 0" class="text-slate-500">
                    Queue console ready. Click Start Payment Queue once Due items are counted.
                  </div>
                  <div
                    v-for="entry in queueLogs"
                    :key="entry.id"
                    :class="
                      entry.level === 'error'
                        ? 'text-rose-400'
                        : entry.level === 'success'
                          ? 'text-emerald-400'
                          : 'text-slate-300'
                    "
                  >
                    <span class="text-slate-500 mr-1.5">({{ entry.checkedCount }}/{{ entry.totalCount }}) </span>
                    <span>{{ entry.prefix }}</span>
                    <strong v-if="entry.transactionNumber" class="font-bold text-white">{{ entry.transactionNumber }}</strong>
                    <span>{{ entry.suffix }}</span>
                  </div>
                </div>

                <div class="flex flex-col gap-2 text-xs text-slate-300">
                  <label class="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      v-model="doNotSkipFailed"
                      type="checkbox"
                      class="rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-0"
                    />
                    <span>Do Not Skip Failed Transactions</span>
                  </label>
                  <div class="flex items-center justify-between gap-2">
                    <label class="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        v-model="playSounds"
                        type="checkbox"
                        class="rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-0"
                      />
                      <span>Make a sound if a transaction failed/succeeded</span>
                    </label>
                    <div class="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        @click="playSuccessSound()"
                        class="rounded border border-slate-700 bg-slate-800 hover:bg-slate-700 px-1.5 py-0.5 text-[10px] text-emerald-300 cursor-pointer"
                      >
                        OK
                      </button>
                      <button
                        type="button"
                        @click="playFailureSound()"
                        class="rounded border border-slate-700 bg-slate-800 hover:bg-slate-700 px-1.5 py-0.5 text-[10px] text-rose-300 cursor-pointer"
                      >
                        Fail
                      </button>
                    </div>
                  </div>
                  <label class="flex items-center gap-2 cursor-pointer select-none">
                    <input
                      v-model="showDebugMode"
                      type="checkbox"
                      class="rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-0"
                    />
                    <span>Show Debug Mode</span>
                  </label>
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
