<script lang="ts" setup>
import { computed, ref } from 'vue';

interface LoginEntry {
  label: string;
  email: string;
  note?: string;
}

const portalUrl = import.meta.env.WXT_DOB_PORTAL_URL || 'https://a810-dobnow.nyc.gov/publish/Index.html#!/';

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

const copiedEmail = ref<string | null>(null);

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
</script>

<template>
  <div class="min-h-screen bg-slate-950 text-slate-100 p-4 flex flex-col gap-4">
    <header class="flex items-center justify-between border-b border-slate-800 pb-3">
      <div>
        <h1 class="text-base font-semibold tracking-tight text-white">EnergiDash LL97</h1>
        <p class="text-xs text-slate-400">Local DOB NOW Assistant</p>
      </div>
      <span class="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300 border border-emerald-500/30">
        Local
      </span>
    </header>

    <section class="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5">
      <p class="text-xs font-medium uppercase tracking-wider text-slate-400 mb-2">Portal</p>
      <a
        :href="portalUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="flex items-center justify-between gap-2 rounded-lg bg-sky-600 hover:bg-sky-500 active:bg-sky-700 transition-colors px-3.5 py-2.5 text-sm font-medium text-white no-underline"
      >
        <span>Open DOB NOW Public Portal</span>
        <span aria-hidden="true">&#8599;</span>
      </a>
      <p class="mt-2 text-[11px] text-slate-400 break-all">{{ portalUrl }}</p>
    </section>

    <section class="flex flex-col gap-2.5">
      <div class="flex items-center justify-between">
        <h2 class="text-xs font-medium uppercase tracking-wider text-slate-400">Logins (.env)</h2>
        <span class="text-xs text-slate-500">{{ parsed.items.length }} configured</span>
      </div>

      <div
        v-if="parsed.error"
        class="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200"
      >
        {{ parsed.error }}
      </div>

      <div
        v-else-if="parsed.items.length === 0"
        class="rounded-lg border border-slate-800 bg-slate-900/50 p-3 text-xs text-slate-400"
      >
        No logins found. Add entries to WXT_DOB_LOGINS in your .env file and restart npm run dev.
      </div>

      <ul v-else class="flex flex-col gap-2 list-none p-0 m-0">
        <li
          v-for="(item, idx) in parsed.items"
          :key="idx"
          class="rounded-xl border border-slate-800 bg-slate-900/70 p-3 flex flex-col gap-1.5"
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
    </section>
  </div>
</template>
