import { browser } from 'wxt/browser';

export interface ScraperStep {
  id: string;
  title: string;
  description: string;
  completed: boolean;
  detail: string;
  okLabel: string;
  pendingLabel: string;
  actionUrl?: string;
  actionLabel?: string;
}

const DOB_ORIGIN = 'https://a810-dobnow.nyc.gov';
const WELCOME_PHRASE = 'Welcome to DOB NOW, the self-service online tool that enables';
export const LOCAL_LAW_PAYMENT_DASHBOARD_URL =
  'https://a810-dobnow.nyc.gov/Publish/LocalLawPayment/index.html#!/dashBoard';
const LOCAL_LAW_PAYMENT_REGEX = /^https:\/\/a810-dobnow\.nyc\.gov\/Publish\/LocalLawPayment\//i;

export function isDobNowDashboardUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  try {
    const url = new URL(rawUrl);
    if (url.origin.toLowerCase() !== DOB_ORIGIN) return false;
    if (url.pathname.toLowerCase() !== '/publish/index.html') return false;

    const [hashRoute, hashQuery = ''] = url.hash.split('?');
    if (!/^#!\/maindashboard$/i.test(hashRoute)) return false;

    const params = new URLSearchParams(hashQuery);
    let hasAuthToken = false;
    let hasContactGuid = false;
    for (const [key, value] of params.entries()) {
      const lower = key.toLowerCase();
      if (lower === 'authtoken' && value.trim().length > 0) hasAuthToken = true;
      if (lower === 'contactguid' && value.trim().length > 0) hasContactGuid = true;
    }
    return hasAuthToken && hasContactGuid;
  } catch {
    return false;
  }
}

export function isLocalLawPaymentUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  return LOCAL_LAW_PAYMENT_REGEX.test(rawUrl);
}

export const LL97_PAYMENT_REPORTS_URL =
  'https://a810-dobnow.nyc.gov/Publish/LocalLawPayment/index.html#!/LL97PaymentReports';

export function isLl97PaymentReportsUrl(rawUrl?: string): boolean {
  return Boolean(rawUrl && isLocalLawPaymentUrl(rawUrl) && rawUrl.toLowerCase().includes('#!/ll97paymentreports'));
}

/** Text that identifies the "Submit Local Law 97 Payment" page in DOB NOW. */
export const SUBMIT_LL97_PAYMENT_PHRASE = 'Submit Local Law 97 Payment to the NYC Department of Buildings';

/** Import Data step: ready when any a810-dobnow.nyc.gov tab shows the Submit Local Law 97 Payment page. */
export async function checkImportDataPage(): Promise<{ completed: boolean; tabId: number | null; detail: string }> {
  try {
    const tabs = await browser.tabs.query({ url: DOB_ORIGIN + '/*' });
    const loadedTabs = tabs.filter((t) => typeof t.id === 'number' && t.status === 'complete');

    for (const tab of loadedTabs) {
      try {
        const results = await browser.scripting.executeScript({
          target: { tabId: tab.id! },
          args: [SUBMIT_LL97_PAYMENT_PHRASE],
          func: (phrase: string) => {
            const normalize = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
            return normalize(document.body?.innerText ?? '').includes(normalize(phrase));
          },
        });
        if (results.some((entry) => entry.result === true)) {
          return { completed: true, tabId: tab.id!, detail: 'Submit Local Law 97 Payment page is open. Ready to upload data.' };
        }
      } catch {
        // Tab may still be loading; retry on next check.
      }
    }

    return {
      completed: false,
      tabId: null,
      detail:
        loadedTabs.length === 0
          ? 'Open DOB NOW and go to the Submit Local Law 97 Payment page.'
          : 'Waiting for a DOB NOW tab showing "' + SUBMIT_LL97_PAYMENT_PHRASE + '".',
    };
  } catch {
    return { completed: false, tabId: null, detail: 'Unable to inspect open tabs.' };
  }
}

export async function checkLoginStatus(): Promise<{ completed: boolean; detail: string }> {
  try {
    const tabs = await browser.tabs.query({ url: 'https://a810-dobnow.nyc.gov/*' });
    const dashboardTabs = tabs.filter((tab) => isDobNowDashboardUrl(tab.url) && typeof tab.id === 'number' && tab.status === 'complete');

    if (dashboardTabs.length === 0) {
      return {
        completed: false,
        detail: 'Waiting for an open DOB NOW dashboard tab.',
      };
    }

    for (const tab of dashboardTabs) {
      try {
        const results = await browser.scripting.executeScript({
          target: { tabId: tab.id! },
          func: (phrase: string) => Boolean(document.body?.innerText?.includes(phrase)),
          args: [WELCOME_PHRASE],
        });
        if (results.some((entry) => entry.result === true)) {
          return {
            completed: true,
            detail: 'DOB NOW dashboard detected and welcome banner confirmed.',
          };
        }
      } catch {
        // Tab may still be loading; retry on next check.
      }
    }

    return {
      completed: false,
      detail: 'Dashboard tab is open, waiting for welcome text to appear.',
    };
  } catch {
    return {
      completed: false,
      detail: 'Unable to inspect open DOB NOW tabs.',
    };
  }
}

export async function checkDataExtractionStatus(): Promise<{ completed: boolean; detail: string }> {
  try {
    const tabs = await browser.tabs.query({ url: 'https://a810-dobnow.nyc.gov/*' });
    const paymentTabs = tabs.filter((tab) => isLocalLawPaymentUrl(tab.url) && typeof tab.id === 'number' && tab.status === 'complete');

    if (paymentTabs.length === 0) {
      return {
        completed: false,
        detail: 'In DOB NOW: Safety, open Energy -> Local Law (97/88) Filing Fee Payments from the dropdown.',
      };
    }

    for (const tab of paymentTabs) {
      try {
        const results = await browser.scripting.executeScript({
          target: { tabId: tab.id! },
          func: () => {
            const text = (document.body?.innerText ?? '').toLowerCase();
            const hasDobNow = text.includes('local law 97 payment');
            const hasSession = Boolean(sessionStorage.getItem('ngStorage-currentUser'));
            return hasDobNow && hasSession;
          },
        });
        if (results.some((entry) => entry.result === true)) {
          return {
            completed: true,
            detail: 'Logged into Local Law Payments and ready for extraction.',
          };
        }
      } catch {
        // Tab may still be loading; retry on next check.
      }
    }

    return {
      completed: false,
      detail: 'Local Law Payments tab is open, waiting for logged-in Local Law Payments page.',
    };
  } catch {
    return {
      completed: false,
      detail: 'Unable to inspect open Local Law Payments tabs.',
    };
  }
}
