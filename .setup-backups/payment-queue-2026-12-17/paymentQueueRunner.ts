import { browser } from 'wxt/browser';
import {
  filterPaymentStatusDue,
  isLocalLawPaymentUrl,
  LOCAL_LAW_PAYMENT_DASHBOARD_URL,
} from './scraperChecks';

export interface PaymentProfile {
  firstName: string;
  lastName: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  phone: string;
  email: string;
  cardName: string;
  cardNumber: string;
  expMonth: string;
  expYear: string;
  cvv: string;
}

export interface QueueRunnerCallbacks {
  getTotalCount: () => number;
  getCheckedCount: () => number;
  shouldStop: () => boolean;
  getDoNotSkipFailed: () => boolean;
  onLog: (
    prefix: string,
    transactionNumber: string | undefined,
    suffix: string,
    level?: 'info' | 'success' | 'error'
  ) => void;
  onCycleStart?: (cycleNumber: number) => void;
  onItemResult: (transactionNumber: string, status: 'succeeded' | 'failed', detail: string) => void;
  onSound: (kind: 'success' | 'failure') => void;
  /** When true, a debug log floats in the bottom-left of the page being automated. */
  isDebugMode?: () => boolean;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function getPaymentProfileFromEnv(): PaymentProfile {
  return {
    firstName: import.meta.env.WXT_PAY_FIRST_NAME || 'Jane',
    lastName: import.meta.env.WXT_PAY_LAST_NAME || 'Doe',
    address: import.meta.env.WXT_PAY_ADDRESS1 || '100 Main St',
    city: import.meta.env.WXT_PAY_CITY || 'New York',
    state: import.meta.env.WXT_PAY_STATE || 'NY',
    zip: import.meta.env.WXT_PAY_ZIP || '10001',
    phone: import.meta.env.WXT_PAY_PHONE || '2125550199',
    email: import.meta.env.WXT_PAY_EMAIL || 'billing@example.com',
    cardName: import.meta.env.WXT_PAY_CARD_NAME || 'Jane Doe',
    cardNumber: import.meta.env.WXT_PAY_CARD_NUMBER || '5555555555554444',
    expMonth: import.meta.env.WXT_PAY_CARD_EXP_MONTH || '12',
    expYear: import.meta.env.WXT_PAY_CARD_EXP_YEAR || '2029',
    cvv: import.meta.env.WXT_PAY_CARD_CVV || '123',
  };
}

async function waitForCondition<T>(
  check: () => Promise<T | null | false | undefined>,
  shouldStop: () => boolean,
  timeoutMs = 60000,
  intervalMs = 400
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shouldStop()) return null;
    try {
      const result = await check();
      if (result) return result;
    } catch {
      // Tab may be navigating; retry until timeout
    }
    await sleep(intervalMs);
  }
  return null;
}

async function findPaymentGridTab(): Promise<number | null> {
  const tabs = await browser.tabs.query({ url: 'https://a810-dobnow.nyc.gov/*' });
  const match = tabs.find((t) => isLocalLawPaymentUrl(t.url) && typeof t.id === 'number');
  return match?.id ?? null;
}

async function clickNextDueRow(
  tabId: number,
  skippedTxNumbers: string[]
): Promise<{ clicked: boolean; transactionNumber?: string; debug?: string }> {
  const results = await browser.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [skippedTxNumbers],
    func: (skipped: string[]) => {
      const skippedSet = new Set(skipped);

      const bodyRows = Array.from(
        document.querySelectorAll<HTMLElement>('.ui-grid-render-container-body .ui-grid-row')
      );
      const rows = bodyRows.length > 0
        ? bodyRows
        : Array.from(document.querySelectorAll<HTMLElement>('.ui-grid-row'));

      const btns = Array.from(
        document.querySelectorAll<HTMLElement>('[ng-click*="openLL97PaymentInfoForm" i]')
      );

      for (let i = 0; i < btns.length; i++) {
        const btn = btns[i];
        const row = rows[i] ?? btn.closest<HTMLElement>('.ui-grid-row');
        const cells = row
          ? Array.from(row.querySelectorAll<HTMLElement>('.ui-grid-cell-contents'))
          : [];
        const transactionNumber = (cells[2]?.textContent ?? '').trim();
        if (transactionNumber && skippedSet.has(transactionNumber)) continue;

        btn.scrollIntoView({ block: 'center' });
        btn.focus();
        btn.click();

        return {
          clicked: true,
          transactionNumber: transactionNumber || 'ROW-' + (i + 1),
          debug: 'rows=' + rows.length + ', btns=' + btns.length,
        };
      }

      return {
        clicked: false,
        debug: 'rows=' + rows.length + ', btns=' + btns.length,
      };
    },
  });
  return (
    (results?.[0]?.result as { clicked: boolean; transactionNumber?: string; debug?: string }) ?? {
      clicked: false,
      debug: 'executeScript returned no result.',
    }
  );
}

async function waitForAndClickButtonByText(
  tabId: number,
  needle: string,
  shouldStop: () => boolean,
  requirePageText?: string,
  timeoutMs = 60000,
  clickIt = true
): Promise<{ clicked: boolean; url?: string }> {
  const res = await waitForCondition(
    async () => {
      const tab = await browser.tabs.get(tabId);
      if (tab.status !== 'complete') return null;

      const results = await browser.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [needle.toLowerCase(), requirePageText ? requirePageText.toLowerCase() : '', clickIt],
        func: (btnNeedle: string, pageNeedle: string, doClick: boolean) => {
          const bodyText = (document.body?.innerText ?? '').toLowerCase();
          if (pageNeedle && !bodyText.includes(pageNeedle)) return null;

          const candidates = Array.from(
            document.querySelectorAll<HTMLElement>(
              'button, a, input[type="button"], input[type="submit"], [role="button"], [role="tab"]'
            )
          );
          for (const el of candidates) {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) continue;
            const label =
              el instanceof HTMLInputElement
                ? (el.value ?? '').trim().toLowerCase()
                : (el.innerText || el.textContent || '').trim().toLowerCase();
            if (label === btnNeedle || label.includes(btnNeedle)) {
              if (doClick) el.click();
              return { clicked: true, url: window.location.href };
            }
          }
          return null;
        },
      });
      return results?.[0]?.result as { clicked: boolean; url?: string } | null;
    },
    shouldStop,
    timeoutMs
  );
  return res ?? { clicked: false };
}

// Highest step the queue is allowed to reach automatically.
// 2 = stop after Step 2 (Credit Card tab clicked and its content loaded; nothing is filled in).
// Raise this as later steps are verified.
const MAX_AUTO_STEP: number = 2;

const STEP_LABELS: Record<number, string> = {
  1: 'Proceed to Pay',
  2: 'CityPay - Credit Card',
};

// ---------------------------------------------------------------------------
// Debug panel (bottom-left floater, only while "Show Debug Mode" is checked)
// ---------------------------------------------------------------------------

type DebugLevel = 'info' | 'data' | 'error';
interface DebugEntry {
  time: string;
  level: DebugLevel;
  message: string;
}

const DEBUG_PANEL_ID = 'll97-debug-panel';
const DEBUG_MAX_ENTRIES = 150;
const debugEntries: DebugEntry[] = [];
let isDebugEnabled: () => boolean = () => false;

/** Never show full card numbers / CVV, even in debug. */
function maskSensitive(field: string, value: string): string {
  if (/cvv|cvn|cvc|security/i.test(field)) return value ? '***' : '';
  if (/card.?num|cc.?num|txtCCCardNumber/i.test(field)) {
    const digits = value.replace(/\D/g, '');
    return digits.length > 4 ? '**** ' + digits.slice(-4) : value;
  }
  return value;
}

/** Adds a line to the debug log and redraws the floater on `tabId` (no-op when debug mode is off). */
async function debugLog(tabId: number | null, level: DebugLevel, message: string): Promise<void> {
  if (!isDebugEnabled()) return;
  debugEntries.push({ time: new Date().toLocaleTimeString(), level, message });
  if (debugEntries.length > DEBUG_MAX_ENTRIES) debugEntries.splice(0, debugEntries.length - DEBUG_MAX_ENTRIES);
  if (tabId === null) return;
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      args: [DEBUG_PANEL_ID, debugEntries],
      func: (id: string, entries: { time: string; level: string; message: string }[]) => {
        let panel = document.getElementById(id);
        if (!panel) {
          panel = document.createElement('div');
          panel.id = id;
          panel.style.cssText = [
            'position:fixed', 'bottom:12px', 'left:12px', 'z-index:2147483646',
            'width:460px', 'max-width:calc(100vw - 24px)', 'max-height:40vh', 'overflow:auto',
            'background:rgba(2,6,23,.94)', 'color:#e2e8f0', 'border:1px solid #475569',
            'border-radius:8px', 'padding:8px 10px',
            'font:11px/1.45 Consolas,Menlo,monospace', 'box-shadow:0 6px 20px rgba(0,0,0,.4)',
          ].join(';');
          document.body.appendChild(panel);
        }
        const color: Record<string, string> = { info: '#cbd5e1', data: '#7dd3fc', error: '#fb7185' };
        const esc = (v: string) =>
          v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
        panel.innerHTML =
          '<div style="font-weight:700;color:#fbbf24;margin-bottom:4px">LL97 Debug</div>' +
          entries
            .map(
              (e) =>
                '<div style="color:' + (color[e.level] ?? '#e2e8f0') + ';white-space:pre-wrap;word-break:break-word">' +
                '<span style="color:#64748b">' + esc(e.time) + '</span> ' + esc(e.message) + '</div>'
            )
            .join('');
        panel.scrollTop = panel.scrollHeight;
      },
    });
  } catch {
    // Tab navigating; the next debugLog call redraws the full history
  }
}

/** Removes the debug floater from every DOB NOW / CityPay tab (used when Debug Mode is unchecked). */
export async function clearDebugPanels(): Promise<void> {
  const tabs = await browser.tabs.query({});
  for (const t of tabs) {
    if (typeof t.id !== 'number' || !t.url || !/nyc\.gov|thepayplace\.com/i.test(t.url)) continue;
    try {
      await browser.scripting.executeScript({
        target: { tabId: t.id },
        args: [DEBUG_PANEL_ID],
        func: (id: string) => document.getElementById(id)?.remove(),
      });
    } catch {
      // ignore tabs we can't script
    }
  }
}

/** Shows/updates a fixed badge in the top-right of the page with the transaction # and step. */
async function showStepBadge(tabId: number, tx: string, step: number, note = ''): Promise<void> {
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      args: [tx, step, STEP_LABELS[step] ?? '', note],
      func: (txNo: string, stepNo: number, stepLabel: string, extra: string) => {
        const ID = 'll97-step-badge';
        let box = document.getElementById(ID);
        if (!box) {
          box = document.createElement('div');
          box.id = ID;
          box.style.cssText = [
            'position:fixed', 'top:12px', 'right:12px', 'z-index:2147483647',
            'background:#0f172a', 'color:#fff', 'border:2px solid #38bdf8',
            'border-radius:10px', 'padding:10px 14px', 'min-width:200px',
            'font:13px/1.4 system-ui,Segoe UI,Arial,sans-serif',
            'box-shadow:0 6px 20px rgba(0,0,0,.35)', 'pointer-events:none',
          ].join(';');
          document.body.appendChild(box);
        }
        const esc = (v: string) => v.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
        box.innerHTML =
          '<div style="font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#7dd3fc">LL97 Payment Queue</div>' +
          '<div style="font-size:22px;font-weight:700;margin-top:2px">Step ' + stepNo + '</div>' +
          (stepLabel ? '<div style="color:#cbd5e1">' + esc(stepLabel) + '</div>' : '') +
          '<div style="margin-top:6px">Tx #: <b>' + esc(txNo) + '</b></div>' +
          (extra ? '<div style="margin-top:6px;color:#fbbf24">' + esc(extra) + '</div>' : '');
      },
    });
  } catch {
    // Tab may be navigating; badge is best-effort
  }
}

async function checkProceedNotificationAlert(
  tabId: number
): Promise<{ found: boolean; message: string }> {
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const isVisible = (el: HTMLElement) => {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) return false;
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        };

        const alerts = Array.from(
          document.querySelectorAll<HTMLElement>('div.alert.alert-info.portal-fonts')
        );
        for (const el of alerts) {
          if (!isVisible(el)) continue;
          const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt.toLowerCase().includes('notification')) {
            return { found: true, message: txt.slice(0, 300) };
          }
        }
        return { found: false, message: '' };
      },
    });
    return (
      (results?.[0]?.result as { found: boolean; message: string } | undefined) ?? {
        found: false,
        message: '',
      }
    );
  } catch {
    return { found: false, message: '' };
  }
}

async function interruptibleSleep(ms: number, shouldInterrupt: () => boolean): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (shouldInterrupt()) return;
    await sleep(Math.min(400, deadline - Date.now()));
  }
}

async function waitForNewPaymentDetailsTab(
  existingTabIds: Set<number>,
  shouldStop: () => boolean,
  timeoutMs = 45000
): Promise<number | null> {
  return waitForCondition(
    async () => {
      const tabs = await browser.tabs.query({});
      const newTab = tabs.find(
        (t) =>
          typeof t.id === 'number' &&
          !existingTabIds.has(t.id) &&
          t.status === 'complete' &&
          Boolean(
            t.url &&
              (t.url.includes('citypay') ||
                t.url.includes('thepayplace.com') ||
                t.url.includes('nyc.gov') ||
                (t.title ?? '').toLowerCase().includes('payment details'))
          )
      );
      return newTab?.id ?? null;
    },
    shouldStop,
    timeoutMs
  );
}

async function waitForNewTabOrNotification(
  gridTabId: number,
  existingTabIds: Set<number>,
  baselineAlerts: string[],
  shouldInterrupt: () => boolean,
  timeoutMs = 45000
): Promise<{ outcome: 'tab'; tabId: number } | { outcome: 'notification'; message: string } | { outcome: 'timeout' }> {
  const startedAt = Date.now();
  const res = await waitForCondition(
    async () => {
      // 1. Check if a new Payment Details tab opened
      const tabs = await browser.tabs.query({});
      const newTab = tabs.find(
        (t) =>
          typeof t.id === 'number' &&
          !existingTabIds.has(t.id) &&
          t.status === 'complete' &&
          Boolean(
            t.url &&
              (t.url.includes('citypay') ||
                t.url.includes('thepayplace.com') ||
                t.url.includes('nyc.gov') ||
                (t.title ?? '').toLowerCase().includes('payment details'))
          )
      );
      if (newTab?.id) {
        return { outcome: 'tab' as const, tabId: newTab.id };
      }

      // 2. Otherwise check if a notification modal appeared on the grid/form tab instead
      if (Date.now() - startedAt < 700) return null;
      const results = await browser.scripting.executeScript({
        target: { tabId: gridTabId },
        world: 'MAIN',
        args: [baselineAlerts],
        func: (priorAlerts: string[]) => {
          const isVisible = (el: HTMLElement) => {
            const rect = el.getBoundingClientRect();
            if (rect.width === 0 && rect.height === 0) return false;
            const style = window.getComputedStyle(el);
            return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
          };

          const priorSet = new Set(priorAlerts);
          const modals = Array.from(
            document.querySelectorAll<HTMLElement>(
              '[uib-modal-window], .modal.in, .modal.show, .modal[style*="display: block"], .modal-dialog, [role="dialog"], [role="alertdialog"], .bootbox, .swal2-popup, .ui-dialog, .k-window'
            )
          ).filter(isVisible);

          for (const dlg of modals) {
            const txt = (dlg.innerText || dlg.textContent || '').replace(/\s+/g, ' ').trim();
            if (!txt) continue;
            const lower = txt.toLowerCase();
            if (lower.includes('payment confirmation')) continue;
            if (priorSet.has(txt)) continue;
            return { outcome: 'notification' as const, message: txt.slice(0, 240) };
          }
          return null;
        },
      });
      return results?.[0]?.result as { outcome: 'notification'; message: string } | null;
    },
    shouldInterrupt,
    timeoutMs
  );
  return res ?? { outcome: 'timeout' };
}

async function fillBillingFormAndContinue(
  tabId: number,
  profile: PaymentProfile,
  shouldStop: () => boolean
): Promise<boolean> {
  const ready = await waitForCondition(
    async () => {
      const tab = await browser.tabs.get(tabId);
      if (tab.status !== 'complete') return null;
      const results = await browser.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [profile],
        func: (p: PaymentProfile) => {
          const firstNameEl = document.getElementById('bill_to_forename_cc_entry') as HTMLInputElement | null;
          if (!firstNameEl) return null;

          const setInput = (id: string, value: string) => {
            const el = document.getElementById(id) as HTMLInputElement | null;
            if (!el) return;
            el.focus();
            el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          };

          setInput('bill_to_forename_cc_entry', p.firstName);
          setInput('bill_to_surname_cc_entry', p.lastName);
          setInput('bill_to_address_line1_cc_entry', p.address);
          setInput('bill_to_address_city_cc_entry', p.city);
          setInput('bill_to_address_postal_code_cc_entry', p.zip);
          setInput('bill_to_phone_cc_entry', p.phone);
          setInput('bill_to_email_cc_entry', p.email);
          setInput('email-confirmation', p.email);

          const stateSelect = document.getElementById('bill_to_address_state_cc_entry') as HTMLSelectElement | null;
          if (stateSelect) {
            stateSelect.value = p.state;
            stateSelect.dispatchEvent(new Event('change', { bubbles: true }));
            const win = window as unknown as {
              $?: (el: Element) => { trigger: (ev: string) => void };
              jQuery?: (el: Element) => { trigger: (ev: string) => void };
              validateCcBillToState?: () => void;
            };
            const jq = win.jQuery || win.$;
            if (jq) {
              jq(stateSelect).trigger('chosen:updated');
              jq(stateSelect).trigger('change');
            }
            if (typeof win.validateCcBillToState === 'function') {
              win.validateCcBillToState();
            }
          }

          const continueBtn = document.getElementById('cc_process_payment_button') as HTMLButtonElement | null;
          if (!continueBtn) return null;
          continueBtn.click();
          return true;
        },
      });
      return results?.[0]?.result === true ? true : null;
    },
    shouldStop,
    45000
  );
  return Boolean(ready);
}

async function fillPaymentMethodFormAndNext(
  tabId: number,
  profile: PaymentProfile,
  shouldStop: () => boolean
): Promise<boolean> {
  const ready = await waitForCondition(
    async () => {
      const tab = await browser.tabs.get(tabId);
      if (tab.status !== 'complete') return null;
      const results = await browser.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [profile],
        func: (p: PaymentProfile) => {
          const cardNumEl = document.getElementById('ctl00_MainContent_txtCCCardNumber') as HTMLInputElement | null;
          if (!cardNumEl) return null;

          const setInput = (id: string, value: string) => {
            const el = document.getElementById(id) as HTMLInputElement | null;
            if (!el) return;
            el.focus();
            el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
          };

          setInput('ctl00_MainContent_txtCCCardName', p.cardName);
          setInput('ctl00_MainContent_txtCCCardNumber', p.cardNumber);
          setInput('ctl00_MainContent_txtCCCVV2', p.cvv);

          const monthSelect = document.getElementById('ctl00_MainContent_lstCCExpMonth') as HTMLSelectElement | null;
          if (monthSelect) {
            monthSelect.value = p.expMonth.trim().padStart(2, '0');
            monthSelect.dispatchEvent(new Event('change', { bubbles: true }));
          }

          const yearSelect = document.getElementById('ctl00_MainContent_lstCCExpYear') as HTMLSelectElement | null;
          if (yearSelect) {
            const cleanYear = p.expYear.trim();
            const twoDigit = cleanYear.slice(-2);
            const matchedOpt = Array.from(yearSelect.options).find(
              (opt) => opt.value === cleanYear || opt.value === twoDigit || opt.textContent?.trim() === cleanYear
            );
            if (matchedOpt) {
              yearSelect.value = matchedOpt.value;
              yearSelect.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }

          const nextBtn = document.getElementById('ctl00_MainContent_btnNext') as HTMLInputElement | null;
          if (!nextBtn) return null;
          nextBtn.click();
          return true;
        },
      });
      return results?.[0]?.result === true ? true : null;
    },
    shouldStop,
    45000
  );
  return Boolean(ready);
}

async function waitForPaymentResults(
  tabId: number,
  shouldStop: () => boolean
): Promise<{ declined: boolean; found: boolean }> {
  const res = await waitForCondition(
    async () => {
      const tab = await browser.tabs.get(tabId);
      if (tab.status !== 'complete') return null;
      const results = await browser.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () => {
          const text = (document.body?.innerText ?? '').toLowerCase();
          if (!text.includes('payment results')) return null;
          return {
            found: true,
            declined: text.includes('payment was declined'),
          };
        },
      });
      return results?.[0]?.result as { declined: boolean; found: boolean } | null;
    },
    shouldStop,
    60000
  );
  return res ?? { declined: false, found: false };
}

// ---------------------------------------------------------------------------
// Queue state (mirrored to chrome.storage.session so it survives a side-panel reload)
// ---------------------------------------------------------------------------

/** Why a transaction was skipped. Add new reasons here as later steps are built. */
export type FailReason =
  | 'needs-data-notification' // Step 1: "Notification" modal - filing data must be filled out first
  | 'proceed-to-pay-timeout' // Step 1: "Proceed to Pay" never became visible
  | 'step1-modal-timeout' // Step 1: neither Notification nor Payment Confirmation modal appeared
  | 'pay-now-not-found' // Step 1: Payment Confirmation modal had no clickable "Pay Now"
  | 'payment-page-timeout' // Step 2: CityPay page never loaded
  | 'credit-card-option-not-found' // Step 2: no "Credit Card" option on CityPay
  | 'billing-form-not-found' // Step 2: billing form never appeared after choosing Credit Card
  | 'billing-fields-missing' // Step 2: some billing fields could not be filled
  | 'billing-not-accepted'; // Step 2: Continue clicked but the page did not move on

export interface ProcessedTransaction {
  transactionNumber: string;
  page: number;
  index: number;
  status: 'succeeded' | 'failed';
  failedAtStep?: number;
  reason?: FailReason;
  detail?: string;
  at: string;
}

export interface QueueState {
  currentPage: number;
  /** 0-based row index within the current grid page (Due filter applied). */
  currentIndex: number;
  currentTransaction: string | null;
  currentStep: number;
  processedTransactionData: ProcessedTransaction[];
}

export const QUEUE_STATE_KEY = 'll97QueueState';

async function saveQueueState(state: QueueState): Promise<void> {
  try {
    await browser.storage.session.set({ [QUEUE_STATE_KEY]: state });
  } catch {
    // storage permission missing or unavailable; in-memory state still works
  }
}

export async function loadQueueState(): Promise<QueueState | null> {
  try {
    const res = await browser.storage.session.get(QUEUE_STATE_KEY);
    return (res?.[QUEUE_STATE_KEY] as QueueState | undefined) ?? null;
  } catch {
    return null;
  }
}

async function readGridPage(tabId: number): Promise<number> {
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId },
      func: () => {
        const input = document.querySelector<HTMLInputElement>('.ui-grid-pager-control-input');
        const n = Number.parseInt(input?.value ?? '', 10);
        return Number.isFinite(n) && n > 0 ? n : 1;
      },
    });
    return (results?.[0]?.result as number | undefined) ?? 1;
  } catch {
    return 1;
  }
}

/** Clicks the payment-form button of the Due row at `index`, unless that row was already processed. */
async function clickDueRowAtIndex(
  tabId: number,
  index: number,
  processedTx: string[]
): Promise<{ clicked: boolean; alreadyProcessed?: boolean; transactionNumber?: string; rowCount: number }> {
  const results = await browser.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [index, processedTx],
    func: (idx: number, processed: string[]) => {
      const bodyRows = Array.from(
        document.querySelectorAll<HTMLElement>('.ui-grid-render-container-body .ui-grid-row')
      );
      const rows = bodyRows.length > 0
        ? bodyRows
        : Array.from(document.querySelectorAll<HTMLElement>('.ui-grid-row'));
      const btns = Array.from(
        document.querySelectorAll<HTMLElement>('[ng-click*="openLL97PaymentInfoForm" i]')
      );
      if (idx >= btns.length) return { clicked: false, rowCount: btns.length };

      const btn = btns[idx];
      // ui-grid can split one logical row across render containers (pinned + body),
      // so gather this row's cells from every container plus the button's own row.
      const rowParts = new Set<HTMLElement>();
      const own = btn.closest<HTMLElement>('.ui-grid-row');
      if (own) rowParts.add(own);
      if (rows[idx]) rowParts.add(rows[idx]);
      document.querySelectorAll<HTMLElement>('.ui-grid-render-container').forEach((c) => {
        const r = c.querySelectorAll<HTMLElement>('.ui-grid-row')[idx];
        if (r) rowParts.add(r);
      });
      let transactionNumber = '';
      for (const part of rowParts) {
        for (const cell of Array.from(part.querySelectorAll<HTMLElement>('.ui-grid-cell-contents'))) {
          const m = (cell.textContent ?? '').match(/\bLL\d+\b/i);
          if (m) {
            transactionNumber = m[0].toUpperCase();
            break;
          }
        }
        if (transactionNumber) break;
      }
      if (!transactionNumber) transactionNumber = 'ROW-' + (idx + 1);
      if (processed.includes(transactionNumber)) {
        return { clicked: false, alreadyProcessed: true, transactionNumber, rowCount: btns.length };
      }

      btn.scrollIntoView({ block: 'center' });
      btn.focus();
      btn.click();
      return { clicked: true, transactionNumber, rowCount: btns.length };
    },
  });
  return (
    (results?.[0]?.result as { clicked: boolean; alreadyProcessed?: boolean; transactionNumber?: string; rowCount: number }) ?? {
      clicked: false,
      rowCount: 0,
    }
  );
}

/** Step 1: waits for a visible `.modal-header.ng-scope` saying "Payment Confirmation" or "Notification". */
async function waitForStep1Modal(
  tabId: number,
  shouldStop: () => boolean,
  timeoutMs = 30000
): Promise<{ kind: 'confirmation' | 'notification'; text: string } | null> {
  return waitForCondition(
    async () => {
      const results = await browser.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () => {
          const isVisible = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) return false;
            const st = window.getComputedStyle(el);
            return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
          };
          const norm = (t: string) => t.replace(/\s+/g, ' ').trim();
          const headers = Array.from(document.querySelectorAll<HTMLElement>('.modal-header.ng-scope'));
          for (const h of headers) {
            if (!isVisible(h)) continue;
            const head = norm(h.innerText || h.textContent || '').toLowerCase();
            // Check "payment confirmation" first so it can never be mistaken for a notification.
            if (head.includes('payment confirmation')) {
              return { kind: 'confirmation' as const, text: head };
            }
            if (head.includes('notification')) {
              const box = h.closest<HTMLElement>('.modal-content') ?? h.parentElement ?? h;
              return { kind: 'notification' as const, text: norm(box.innerText || '').slice(0, 300) };
            }
          }
          return null;
        },
      });
      return (results?.[0]?.result as { kind: 'confirmation' | 'notification'; text: string } | null) ?? null;
    },
    shouldStop,
    timeoutMs
  );
}

/** Clicks "Pay Now" inside the visible Payment Confirmation modal only. */
async function clickPayNowInConfirmationModal(
  tabId: number,
  shouldStop: () => boolean,
  timeoutMs = 15000
): Promise<boolean> {
  const res = await waitForCondition(
    async () => {
      const results = await browser.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () => {
          const headers = Array.from(document.querySelectorAll<HTMLElement>('.modal-header.ng-scope'));
          const header = headers.find((h) =>
            (h.innerText || h.textContent || '').toLowerCase().includes('payment confirmation')
          );
          const box = header?.closest<HTMLElement>('.modal-content');
          if (!box) return null;
          const btns = Array.from(
            box.querySelectorAll<HTMLElement>('button, a, input[type="button"], input[type="submit"], [role="button"]')
          );
          for (const el of btns) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            const label = (el instanceof HTMLInputElement ? el.value : el.innerText || el.textContent || '')
              .trim()
              .toLowerCase();
            if (label.includes('pay now')) {
              el.click();
              return true;
            }
          }
          return null;
        },
      });
      return (results?.[0]?.result as boolean | null) ?? null;
    },
    shouldStop,
    timeoutMs
  );
  return res === true;
}

function isDashboardUrl(url?: string): boolean {
  return Boolean(url && isLocalLawPaymentUrl(url) && url.toLowerCase().includes('index.html#!/dashboard'));
}

/** Uses history.back() (not a fresh navigation) so DOB NOW's sessionStorage/Angular state is kept. */
async function returnToDashboardViaHistory(tabId: number, shouldStop: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (shouldStop()) return false;
    const tab = await browser.tabs.get(tabId);
    if (isDashboardUrl(tab.url)) break;
    try {
      await browser.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: () => history.back() });
    } catch {
      // Navigating; check again below
    }
    await waitForCondition(
      async () => {
        const t = await browser.tabs.get(tabId);
        return t.status === 'complete' && isDashboardUrl(t.url) ? true : null;
      },
      shouldStop,
      5000
    );
  }

  const finalTab = await browser.tabs.get(tabId);
  if (!isDashboardUrl(finalTab.url)) return false;

  // Wait for the grid to render again
  const gridReady = await waitForCondition(
    async () => {
      const results = await browser.scripting.executeScript({
        target: { tabId },
        func: () => document.querySelectorAll('[ng-click*="openLL97PaymentInfoForm" i]').length > 0 || null,
      });
      return (results?.[0]?.result as boolean | null) ?? null;
    },
    shouldStop,
    20000
  );
  return gridReady === true;
}

/** Step 2: the CityPay page (a836-citypay.nyc.gov/citypay/...), in a new tab or the same tab. */
async function waitForCityPayPage(shouldStop: () => boolean, timeoutMs = 45000): Promise<number | null> {
  return waitForCondition(
    async () => {
      const tabs = await browser.tabs.query({});
      const match = tabs.find(
        (t) =>
          typeof t.id === 'number' &&
          t.status === 'complete' &&
          Boolean(t.url && t.url.toLowerCase().includes('citypay.nyc.gov'))
      );
      return match?.id ?? null;
    },
    shouldStop,
    timeoutMs
  );
}

// ---------------------------------------------------------------------------
// Step 2 helpers (CityPay billing form)
// ---------------------------------------------------------------------------

const BILLING_FIRST_FIELD_ID = 'bill_to_forename_cc_entry';
const BILLING_CONTINUE_ID = 'cc_process_payment_button';
/** The "Credit Card" tab link on CityPay (a jQuery UI tab anchor). */
const CREDIT_CARD_TAB_SELECTOR = '#ui-id-3';

/** Waits for a visible element matching `selector`, then clicks it. */
async function waitForAndClickSelector(
  tabId: number,
  selector: string,
  shouldStop: () => boolean,
  timeoutMs = 20000
): Promise<{ clicked: boolean; text?: string }> {
  const res = await waitForCondition(
    async () => {
      const tab = await browser.tabs.get(tabId);
      if (tab.status !== 'complete') return null;
      const results = await browser.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [selector],
        func: (sel: string) => {
          const el = document.querySelector<HTMLElement>(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return null;
          el.click();
          return { clicked: true, text: (el.innerText || el.textContent || '').trim() };
        },
      });
      return (results?.[0]?.result as { clicked: boolean; text?: string } | null) ?? null;
    },
    shouldStop,
    timeoutMs
  );
  return res ?? { clicked: false };
}

/** Text that only shows once the Credit Card tab has fully loaded. */
const CREDIT_CARD_READY_TEXT = 'If you are paying with a credit or debit card';

/** Waits for the page to be fully loaded (tab complete + document.readyState === 'complete'). */
async function waitForPageLoaded(tabId: number, shouldStop: () => boolean, timeoutMs = 45000): Promise<boolean> {
  const ok = await waitForCondition(
    async () => {
      const tab = await browser.tabs.get(tabId);
      if (tab.status !== 'complete') return null;
      const results = await browser.scripting.executeScript({
        target: { tabId },
        func: () => (document.readyState === 'complete' ? true : null),
      });
      return (results?.[0]?.result as boolean | null) ?? null;
    },
    shouldStop,
    timeoutMs
  );
  return ok === true;
}

/** Waits until `needle` appears in the page's *visible* text (innerText skips hidden elements). */
async function waitForVisibleText(
  tabId: number,
  needle: string,
  shouldStop: () => boolean,
  timeoutMs = 30000
): Promise<boolean> {
  const ok = await waitForCondition(
    async () => {
      const tab = await browser.tabs.get(tabId);
      if (tab.status !== 'complete') return null;
      const results = await browser.scripting.executeScript({
        target: { tabId },
        args: [needle.toLowerCase()],
        func: (n: string) => {
          const text = (document.body?.innerText ?? '').replace(/\s+/g, ' ').toLowerCase();
          return text.includes(n) ? true : null;
        },
      });
      return (results?.[0]?.result as boolean | null) ?? null;
    },
    shouldStop,
    timeoutMs
  );
  return ok === true;
}

interface BillingFieldReport {
  id: string;
  wanted: string;
  got: string;
  status: 'ok' | 'not-found' | 'mismatch';
  note?: string;
}

/** Fills the billing fields from the .env profile. Does NOT click Continue. */
async function fillBillingForm(
  tabId: number,
  profile: PaymentProfile,
  shouldStop: () => boolean,
  timeoutMs = 30000
): Promise<{ found: boolean; missing: string[]; fields: BillingFieldReport[] }> {
  const res = await waitForCondition(
    async () => {
      const results = await browser.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [profile, BILLING_FIRST_FIELD_ID],
        func: (p: PaymentProfile, firstId: string) => {
          if (!document.getElementById(firstId)) return null; // form not rendered yet
          const fields: {
            id: string;
            wanted: string;
            got: string;
            status: 'ok' | 'not-found' | 'mismatch';
            note?: string;
          }[] = [];
          const digits = (v: string) => v.replace(/\D/g, '');
          const isShown = (el: HTMLElement) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 || r.height > 0;
          };

          /**
           * Sets one input. `fallbackKeyword` finds the field by id/name if the expected id is absent.
           * `digitsOnly` accepts page reformatting, e.g. 2125550199 -> (212) 555-0199.
           */
          const setInput = (id: string, value: string, opts: { fallbackKeyword?: string; digitsOnly?: boolean } = {}) => {
            let el = document.getElementById(id) as HTMLInputElement | null;
            let note: string | undefined;
            if (!el && opts.fallbackKeyword) {
              const kw = opts.fallbackKeyword;
              const alt = Array.from(
                document.querySelectorAll<HTMLInputElement>('input[id*="' + kw + '" i], input[name*="' + kw + '" i]')
              ).find(isShown);
              if (alt) {
                el = alt;
                note = 'expected #' + id + ', used #' + (alt.id || '(no id)') + ' [name=' + (alt.name || '') + ']';
              }
            }
            if (!el) {
              fields.push({ id, wanted: value, got: '', status: 'not-found' });
              return;
            }
            el.focus();
            el.value = value;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            el.dispatchEvent(new Event('blur', { bubbles: true }));
            const got = el.value;
            const ok = opts.digitsOnly ? digits(got) === digits(value) : got === value;
            const extra = 'maxlength=' + (el.maxLength >= 0 ? el.maxLength : 'none') + ', type=' + el.type;
            fields.push({
              id: el.id || id,
              wanted: value,
              got,
              status: ok ? 'ok' : 'mismatch',
              note: note ? note + '; ' + extra : ok ? undefined : extra,
            });
          };

          setInput('bill_to_forename_cc_entry', p.firstName);
          setInput('bill_to_surname_cc_entry', p.lastName);
          setInput('bill_to_address_line1_cc_entry', p.address);
          setInput('bill_to_address_city_cc_entry', p.city);
          setInput('bill_to_address_postal_code_cc_entry', p.zip, { fallbackKeyword: 'postal', digitsOnly: true });
          setInput('bill_to_phone_cc_entry', p.phone, { fallbackKeyword: 'phone', digitsOnly: true });
          setInput('bill_to_email_cc_entry', p.email);
          setInput('email-confirmation', p.email);

          const stateId = 'bill_to_address_state_cc_entry';
          const stateSelect = document.getElementById(stateId) as HTMLSelectElement | null;
          if (!stateSelect) {
            fields.push({ id: stateId, wanted: p.state, got: '', status: 'not-found' });
          } else {
            const want = p.state.trim().toLowerCase();
            const opt = Array.from(stateSelect.options).find(
              (o) => o.value.trim().toLowerCase() === want || o.text.trim().toLowerCase() === want
            );
            if (!opt) {
              fields.push({ id: stateId, wanted: p.state, got: stateSelect.value, status: 'mismatch', note: 'no matching option' });
            } else {
              stateSelect.value = opt.value;
              stateSelect.dispatchEvent(new Event('change', { bubbles: true }));
              const win = window as unknown as {
                $?: (el: Element) => { trigger: (ev: string) => void };
                jQuery?: (el: Element) => { trigger: (ev: string) => void };
                validateCcBillToState?: () => void;
              };
              const jq = win.jQuery || win.$;
              if (jq) {
                jq(stateSelect).trigger('chosen:updated');
                jq(stateSelect).trigger('change');
              }
              if (typeof win.validateCcBillToState === 'function') win.validateCcBillToState();
              fields.push({ id: stateId, wanted: p.state, got: stateSelect.value, status: 'ok' });
            }
          }

          // List every visible input id on the page, to spot renamed fields quickly.
          const pageIds = Array.from(document.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select'))
            .filter((el) => isShown(el) && el.type !== 'hidden')
            .map((el) => el.id || '[name=' + (el.getAttribute('name') ?? '?') + ']');

          return { found: true, fields, pageIds };
        },
      });
      return (
        (results?.[0]?.result as { found: boolean; fields: BillingFieldReport[]; pageIds: string[] } | null) ?? null
      );
    },
    shouldStop,
    timeoutMs
  );
  if (!res) return { found: false, missing: [], fields: [] };

  for (const f of res.fields) {
    await debugLog(
      tabId,
      f.status === 'ok' ? 'data' : 'error',
      (f.status === 'ok' ? 'OK      ' : f.status === 'not-found' ? 'MISSING ' : 'MISMATCH') +
        ' #' + f.id + '  sent="' + maskSensitive(f.id, f.wanted) + '"' +
        (f.status === 'not-found' ? '' : '  page has="' + maskSensitive(f.id, f.got) + '"') +
        (f.note ? '  (' + f.note + ')' : '')
    );
  }
  if (res.fields.some((f) => f.status !== 'ok')) {
    await debugLog(tabId, 'info', 'Visible inputs on page: ' + res.pageIds.join(', '));
  }

  const missing = res.fields
    .filter((f) => f.status !== 'ok')
    .map((f) =>
      f.status === 'not-found'
        ? f.id + ' (not found)'
        : f.id + ' (sent "' + maskSensitive(f.id, f.wanted) + '", page has "' + maskSensitive(f.id, f.got) + '")'
    );
  return { found: true, missing, fields: res.fields };
}

/** Clicks Continue, then waits for the billing form to go away. Returns visible error text if it doesn't. */
async function submitBillingForm(
  tabId: number,
  shouldStop: () => boolean,
  timeoutMs = 20000
): Promise<{ accepted: boolean; detail: string }> {
  const clicked = await browser.scripting
    .executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [BILLING_CONTINUE_ID],
      func: (btnId: string) => {
        const btn = document.getElementById(btnId) as HTMLElement | null;
        if (!btn) return false;
        btn.click();
        return true;
      },
    })
    .then((r) => r?.[0]?.result === true)
    .catch(() => false);
  if (!clicked) return { accepted: false, detail: 'Continue button (#' + BILLING_CONTINUE_ID + ') not found' };
  await debugLog(tabId, 'info', 'Clicked Continue (#' + BILLING_CONTINUE_ID + '). Waiting for the billing form to go away...');

  const moved = await waitForCondition(
    async () => {
      const tab = await browser.tabs.get(tabId);
      if (tab.status !== 'complete') return null; // navigating
      const results = await browser.scripting.executeScript({
        target: { tabId },
        args: [BILLING_FIRST_FIELD_ID],
        func: (firstId: string) => {
          const el = document.getElementById(firstId);
          if (!el) return true;
          const r = el.getBoundingClientRect();
          return r.width === 0 && r.height === 0 ? true : null; // form hidden = moved on
        },
      });
      return (results?.[0]?.result as boolean | null) ?? null;
    },
    shouldStop,
    timeoutMs
  );
  if (moved) return { accepted: true, detail: '' };

  // Still on the billing form - collect any visible validation messages.
  let errors = '';
  try {
    const results = await browser.scripting.executeScript({
      target: { tabId },
      func: () => {
        const msgs = Array.from(
          document.querySelectorAll<HTMLElement>('.error, .has-error, .field-error, .alert-danger, [aria-invalid="true"]')
        )
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 || r.height > 0;
          })
          .map((el) => (el instanceof HTMLInputElement ? 'invalid: #' + el.id : (el.innerText || '').trim()))
          .filter(Boolean);
        return Array.from(new Set(msgs)).join(' | ').slice(0, 300);
      },
    });
    errors = (results?.[0]?.result as string) ?? '';
  } catch {
    // ignore
  }
  await debugLog(tabId, 'error', 'Continue not accepted. Page errors: ' + (errors || '(none visible)'));
  return { accepted: false, detail: errors || 'still on billing form after Continue' };
}

export async function runPaymentQueue(callbacks: QueueRunnerCallbacks): Promise<void> {
  const profile = getPaymentProfileFromEnv();
  const skippedFailedTx: string[] = [];
  let rememberedProceedToPayUrl = '';
  let cycleNumber = 0;

  const total = callbacks.getTotalCount();
  if (total <= 0) {
    callbacks.onLog('No Due items found to process.', undefined, '', 'info');
    return;
  }

  callbacks.onLog('Starting Payment Queue for ' + total + ' Due item(s).', undefined, '', 'info');

  isDebugEnabled = callbacks.isDebugMode ?? (() => false);
  debugEntries.length = 0;
  /** Tab the queue is currently working in (for the debug floater). */
  let activeTabId: number | null = null;

  const state: QueueState = {
    currentPage: 1,
    currentIndex: 0,
    currentTransaction: null,
    currentStep: 0,
    processedTransactionData: [],
  };
  await saveQueueState(state);

  const failTransaction = async (tx: string, step: number, reason: FailReason, detail: string) => {
    state.processedTransactionData.push({
      transactionNumber: tx,
      page: state.currentPage,
      index: state.currentIndex,
      status: 'failed',
      failedAtStep: step,
      reason,
      detail,
      at: new Date().toISOString(),
    });
    state.currentTransaction = null;
    state.currentStep = 0;
    await saveQueueState(state);
    callbacks.onItemResult(tx, 'failed', 'Step ' + step + ' - ' + reason + (detail ? ': ' + detail : ''));
    callbacks.onSound('failure');
    callbacks.onLog('Marked failed at Step ' + step + ' (' + reason + '): ', tx, detail ? ' - ' + detail : '', 'error');
    await debugLog(activeTabId, 'error', 'FAILED ' + tx + ' at Step ' + step + ' [' + reason + ']' + (detail ? ': ' + detail : ''));
  };

  while (!callbacks.shouldStop() && callbacks.getCheckedCount() < callbacks.getTotalCount()) {
    const gridTabId = await findPaymentGridTab();
    if (gridTabId === null) {
      callbacks.onLog('Local Law Payments tab not found. Stopping queue.', undefined, '', 'error');
      break;
    }

    await filterPaymentStatusDue();
    await sleep(400);
    state.currentPage = await readGridPage(gridTabId);
    activeTabId = gridTabId;

    const processedTx = state.processedTransactionData.map((p) => p.transactionNumber);
    const rowAction = await clickDueRowAtIndex(gridTabId, state.currentIndex, processedTx);
    if (rowAction.alreadyProcessed) {
      // Grid shifted; this row was already handled - move past it.
      state.currentIndex += 1;
      await saveQueueState(state);
      continue;
    }
    if (!rowAction.clicked || !rowAction.transactionNumber) {
      callbacks.onLog(
        'No Due row at index ' + state.currentIndex + ' on page ' + state.currentPage +
          ' (rows=' + rowAction.rowCount + '). Queue stopped.',
        undefined,
        '',
        'info'
      );
      break;
    }

    cycleNumber += 1;
    callbacks.onCycleStart?.(cycleNumber);
    const tx = rowAction.transactionNumber;
    state.currentTransaction = tx;
    state.currentStep = 1;
    await saveQueueState(state);
    await debugLog(
      gridTabId,
      'info',
      'Step 1: clicked row index ' + state.currentIndex + ' (page ' + state.currentPage + ', rows=' + rowAction.rowCount + ') -> ' + tx
    );
    callbacks.onLog(
      'Opened row ' + (state.currentIndex + 1) + ' (page ' + state.currentPage + ') for ',
      tx,
      '. Waiting for "Proceed to Pay"...',
      'info'
    );

    // ---------------- STEP 1: Proceed to Pay -> modal ----------------
    const proceedVisible = await waitForAndClickButtonByText(
      gridTabId, 'proceed to pay', callbacks.shouldStop, undefined, 60000, false
    );
    if (!proceedVisible.clicked) {
      if (callbacks.shouldStop()) break;
      await failTransaction(tx, 1, 'proceed-to-pay-timeout', '"Proceed to Pay" never appeared');
      break; // unknown page state - stop rather than click around
    }
    await showStepBadge(gridTabId, tx, 1);

    const proceedRes = await waitForAndClickButtonByText(
      gridTabId, 'proceed to pay', callbacks.shouldStop, undefined, 10000
    );
    if (!proceedRes.clicked) {
      if (callbacks.shouldStop()) break;
      await failTransaction(tx, 1, 'proceed-to-pay-timeout', 'could not click "Proceed to Pay"');
      break;
    }
    if (proceedRes.url) rememberedProceedToPayUrl = proceedRes.url;
    callbacks.onLog('Clicked "Proceed to Pay" for ', tx, '. Waiting for Notification / Payment Confirmation modal...', 'info');

    const modal = await waitForStep1Modal(gridTabId, callbacks.shouldStop);
    if (!modal) {
      if (callbacks.shouldStop()) break;
      await failTransaction(tx, 1, 'step1-modal-timeout', 'no Notification or Payment Confirmation modal');
      break;
    }

    await debugLog(gridTabId, modal.kind === 'notification' ? 'error' : 'info', 'Step 1 modal: ' + modal.kind + ' - "' + modal.text + '"');

    if (modal.kind === 'notification') {
      await showStepBadge(gridTabId, tx, 1, 'Notification: data needs filling out - skipping');
      await failTransaction(tx, 1, 'needs-data-notification', modal.text);

      if (callbacks.getDoNotSkipFailed()) {
        callbacks.onLog('Paused on ', tx, ' ("Do Not Skip Failed Transactions" is checked).', 'error');
        break;
      }

      callbacks.onLog('Going back (history) to the Local Law dashboard after ', tx, '...', 'info');
      const back = await returnToDashboardViaHistory(gridTabId, callbacks.shouldStop);
      if (!back) {
        callbacks.onLog('Could not get back to the dashboard grid after ', tx, '. Queue stopped.', 'error');
        break;
      }
      state.currentIndex += 1; // failed row stays "Due", so move to the next one
      await saveQueueState(state);
      continue;
    }

    // Payment Confirmation -> Pay Now
    await showStepBadge(gridTabId, tx, 1, 'Payment Confirmation - clicking Pay Now');
    const payNowClicked = await clickPayNowInConfirmationModal(gridTabId, callbacks.shouldStop);
    if (!payNowClicked) {
      if (callbacks.shouldStop()) break;
      await failTransaction(tx, 1, 'pay-now-not-found', '"Pay Now" not found in Payment Confirmation modal');
      break;
    }
    callbacks.onLog('Clicked "Pay Now" in Payment Confirmation for ', tx, '. Waiting for CityPay page...', 'info');

    // ---------------- STEP 2: CityPay payment page ----------------
    const payTabId = await waitForCityPayPage(callbacks.shouldStop);
    if (payTabId === null) {
      if (callbacks.shouldStop()) break;
      await failTransaction(tx, 2, 'payment-page-timeout', 'CityPay page did not load');
      break;
    }
    state.currentStep = 2;
    await saveQueueState(state);
    activeTabId = payTabId;
    await debugLog(payTabId, 'info', 'Step 2: CityPay tab found for ' + tx);

    await showStepBadge(payTabId, tx, 2, 'Waiting for page to load...');
    if (!(await waitForPageLoaded(payTabId, callbacks.shouldStop))) {
      if (callbacks.shouldStop()) break;
      await failTransaction(tx, 2, 'payment-page-timeout', 'CityPay page did not finish loading');
      break;
    }

    await showStepBadge(payTabId, tx, 2, 'Selecting Credit Card...');
    const ccRes = await waitForAndClickSelector(payTabId, CREDIT_CARD_TAB_SELECTOR, callbacks.shouldStop);
    if (!ccRes.clicked) {
      if (callbacks.shouldStop()) break;
      await failTransaction(tx, 2, 'credit-card-option-not-found', CREDIT_CARD_TAB_SELECTOR + ' not found/visible on CityPay page');
      break;
    }
    await debugLog(payTabId, 'info', 'Clicked ' + CREDIT_CARD_TAB_SELECTOR + ' (text: "' + (ccRes.text ?? '') + '")');
    callbacks.onLog('Selected "Credit Card" for ', tx, '. Waiting for the Credit Card tab to load...', 'info');

    await showStepBadge(payTabId, tx, 2, 'Waiting for Credit Card tab to load...');
    if (!(await waitForVisibleText(payTabId, CREDIT_CARD_READY_TEXT, callbacks.shouldStop))) {
      if (callbacks.shouldStop()) break;
      await failTransaction(tx, 2, 'billing-form-not-found', 'Credit Card tab never showed "' + CREDIT_CARD_READY_TEXT + '"');
      break;
    }
    callbacks.onLog('Credit Card tab loaded for ', tx, '.', 'info');
    await debugLog(payTabId, 'info', 'Credit Card tab ready (saw "' + CREDIT_CARD_READY_TEXT + '").');

    if (MAX_AUTO_STEP <= 2) {
      await showStepBadge(payTabId, tx, 2, 'Credit Card tab loaded. Paused here');
      callbacks.onLog('Step 2 complete for ', tx, ': Credit Card tab loaded. Queue paused.', 'info');
      await debugLog(payTabId, 'info', 'Paused after Step 2 (MAX_AUTO_STEP = 2). Billing fields not touched.');
      break;
    }

    // ---- Below runs only when MAX_AUTO_STEP > 2 (billing fill + Continue; to become Step 3) ----
    await showStepBadge(payTabId, tx, 2, 'Filling billing information...');
    const fill = await fillBillingForm(payTabId, profile, callbacks.shouldStop);
    if (!fill.found) {
      if (callbacks.shouldStop()) break;
      await failTransaction(tx, 2, 'billing-form-not-found', 'billing form did not appear after choosing Credit Card');
      break;
    }
    if (fill.missing.length > 0) {
      await showStepBadge(payTabId, tx, 2, 'Billing fields missing - stopped');
      await failTransaction(tx, 2, 'billing-fields-missing', fill.missing.join(', '));
      break;
    }
    await sleep(600); // let the page's validators run before submitting

    await showStepBadge(payTabId, tx, 2, 'Clicking Continue...');
    const submit = await submitBillingForm(payTabId, callbacks.shouldStop);
    if (!submit.accepted) {
      if (callbacks.shouldStop()) break;
      await showStepBadge(payTabId, tx, 2, 'Billing not accepted - stopped');
      await failTransaction(tx, 2, 'billing-not-accepted', submit.detail);
      break;
    }
    callbacks.onLog('Billing information submitted for ', tx, '.', 'success');
    await debugLog(payTabId, 'info', 'Billing accepted for ' + tx + '.');

    if (MAX_AUTO_STEP <= 2) {
      await showStepBadge(payTabId, tx, 2, 'Billing submitted. Paused: steps after 2 are disabled');
      callbacks.onLog('Step 2 complete for ', tx, '. Steps after 2 are disabled; queue paused.', 'info');
      break;
    }

    const chooseMethodRes = await waitForAndClickButtonByText(
      payTabId,
      'next',
      callbacks.shouldStop,
      'choose method of payment'
    );
    if (!chooseMethodRes.clicked) {
      callbacks.onLog('Timed out on "Choose Method of Payment" for ', tx, '.', 'error');
      break;
    }
    callbacks.onLog('Passed "Choose Method of Payment" for ', tx, '. Filling Payment Method card fields...', 'info');

    const form2Ok = await fillPaymentMethodFormAndNext(payTabId, profile, callbacks.shouldStop);
    if (!form2Ok) {
      callbacks.onLog('Failed to fill Payment Method form or click Next for ', tx, '.', 'error');
      break;
    }
    callbacks.onLog('Submitted Payment Method for ', tx, '. Waiting for Payment Review...', 'info');

    const reviewRes = await waitForAndClickButtonByText(
      payTabId,
      'pay now',
      callbacks.shouldStop,
      'payment review'
    );
    if (!reviewRes.clicked) {
      callbacks.onLog('Timed out on "Payment Review" for ', tx, '.', 'error');
      break;
    }
    callbacks.onLog('Clicked "Pay Now" on Payment Review for ', tx, '. Waiting for Payment Results...', 'info');

    const resultPage = await waitForPaymentResults(payTabId, callbacks.shouldStop);
    if (!resultPage.found) {
      callbacks.onLog('Timed out waiting for Payment Results on ', tx, '.', 'error');
      break;
    }

    if (resultPage.declined) {
      callbacks.onItemResult(tx, 'failed', 'Payment was declined');
      callbacks.onSound('failure');
      callbacks.onLog('Payment was declined for ', tx, '.', 'error');

      if (callbacks.getDoNotSkipFailed()) {
        callbacks.onLog(
          'Paused on failed transaction ',
          tx,
          ' ("Do Not Skip Failed Transactions" is checked).',
          'error'
        );
        break;
      }

      skippedFailedTx.push(tx);
      callbacks.onLog('Clicking Exit after declined payment for ', tx, '...', 'info');
      await waitForAndClickButtonByText(payTabId, 'exit', callbacks.shouldStop);
      await sleep(1000);
    } else {
      callbacks.onItemResult(tx, 'succeeded', 'Payment completed');
      callbacks.onSound('success');
      callbacks.onLog('Payment succeeded for ', tx, '!', 'success');

      await waitForAndClickButtonByText(payTabId, 'exit', callbacks.shouldStop, undefined, 10000);
      await sleep(1000);
    }

    if (rememberedProceedToPayUrl) {
      callbacks.onLog('Returned to Proceed to Pay page for ', tx, '; returning to Local Law Payments grid...', 'info');
    }

    if (payTabId !== gridTabId) {
      try {
        await browser.tabs.remove(payTabId);
      } catch {
        // Already closed
      }
    }
    await browser.tabs.update(gridTabId, { url: LOCAL_LAW_PAYMENT_DASHBOARD_URL, active: true });
    await sleep(2000);
  }
}
