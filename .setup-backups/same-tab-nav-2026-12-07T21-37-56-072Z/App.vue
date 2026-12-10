<script lang="ts" setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { browser } from 'wxt/browser';
import {
  LOCAL_LAW_PAYMENT_DASHBOARD_URL,
  checkDataExtractionStatus,
  checkLoginStatus,
  openLocalLawPaymentsTab,
  type ScraperStep,
} from './scraperChecks';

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
    title: 'Data Extraction',
    description: 'Confirms Local Law Payments dashboard is open and loaded.',
    completed: false,
    detail: 'Checking open tabs...',
    okLabel: 'Ready',
    pendingLabel: 'Not Ready',
    actionUrl: LOCAL_LAW_PAYMENT_DASHBOARD_URL,
    actionLabel: 'Open Local Law Payments',
  },
  {
    id: 'data-uploading',
    title: 'Data Uploading',
    description: '',
    completed: false,
    detail: '',
    okLabel: 'Uploaded',
    pendingLabel: 'Pending',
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

    if (loginResult.completed) {
      loginConfirmedForSession.value = true;
    }

    const loginStep = steps.value.find((s) => s.id === 'login-check');
    if (loginStep) {
      if (loginConfirmedForSession.value) {
        loginStep.completed = true;
        loginStep.detail = loginResult.completed
          ? loginResult.detail
          : 'Login confirmed for this session (DOB NOW dashboard tab closed).';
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
  if (step.id === 'data-extraction') {
    await openLocalLawPaymentsTab();
    return;
  }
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

let pollTimer: number | undefined;

const handleTabEvent = () => {
  void runChecks();
};

onMounted(() => {
  document.title = appName;
  void runChecks();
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

    <!-- Collapsible: WEB SCRAPER STATUS -->
    <section class="rounded-xl border border-slate-800 bg-slate-900/60 overflow-hidden">
      <div class="flex items-center justify-between px-3.5 py-2.5 hover:bg-slate-800/60 transition-colors">
        <button
          type="button"
          @click="scraperOpen = !scraperOpen"
          class="flex-1 flex items-center gap-2 text-left cursor-pointer"
        >
          <span class="text-xs font-semibold uppercase tracking-wider text-slate-200">WEB SCRAPER STATUS</span>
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
            aria-label="Toggle Web Scraper Status"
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
