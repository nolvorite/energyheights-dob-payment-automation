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

export async function openLocalLawPaymentsTab(): Promise<void> {
  const tabs = await browser.tabs.query({ url: 'https://a810-dobnow.nyc.gov/*' });

  // 1. If Local Law Payments is already open, focus it without reloading.
  const existingPaymentTab = tabs.find((t) => isLocalLawPaymentUrl(t.url) && typeof t.id === 'number');
  if (existingPaymentTab?.id !== undefined) {
    await browser.tabs.update(existingPaymentTab.id, { active: true });
    if (existingPaymentTab.windowId !== undefined) {
      await browser.windows.update(existingPaymentTab.windowId, { focused: true }).catch(() => {});
    }
    return;
  }

  // 2. Otherwise reuse the logged-in DOB NOW tab so sessionStorage stays intact.
  const dobTab =
    tabs.find((t) => isDobNowDashboardUrl(t.url) && typeof t.id === 'number') ??
    tabs.find((t) => typeof t.id === 'number');

  if (dobTab?.id !== undefined) {
    await browser.tabs.update(dobTab.id, {
      url: LOCAL_LAW_PAYMENT_DASHBOARD_URL,
      active: true,
    });
    if (dobTab.windowId !== undefined) {
      await browser.windows.update(dobTab.windowId, { focused: true }).catch(() => {});
    }
    return;
  }

  // 3. Fallback: open in a new tab if no DOB NOW tab exists.
  await browser.tabs.create({ url: LOCAL_LAW_PAYMENT_DASHBOARD_URL });
}

export async function checkLoginStatus(): Promise<{ completed: boolean; detail: string }> {
  try {
    const tabs = await browser.tabs.query({ url: 'https://a810-dobnow.nyc.gov/*' });
    const dashboardTabs = tabs.filter((tab) => isDobNowDashboardUrl(tab.url) && typeof tab.id === 'number');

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
    const paymentTabs = tabs.filter((tab) => isLocalLawPaymentUrl(tab.url) && typeof tab.id === 'number');

    if (paymentTabs.length === 0) {
      return {
        completed: false,
        detail: 'Open the Local Law Payments dashboard to begin data extraction.',
      };
    }

    for (const tab of paymentTabs) {
      try {
        const results = await browser.scripting.executeScript({
          target: { tabId: tab.id! },
          func: () => {
            const text = (document.body?.innerText ?? '').toLowerCase();
            const hasDobNow = text.includes('dob now');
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
      detail: 'Local Law Payments tab is open, waiting for logged-in DOB Now page.',
    };
  } catch {
    return {
      completed: false,
      detail: 'Unable to inspect open Local Law Payments tabs.',
    };
  }
}
