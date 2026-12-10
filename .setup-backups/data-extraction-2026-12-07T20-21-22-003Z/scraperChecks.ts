import { browser } from 'wxt/browser';

export interface ScraperStep {
  id: string;
  title: string;
  description: string;
  completed: boolean;
  detail: string;
}

const DOB_ORIGIN = 'https://a810-dobnow.nyc.gov';
const WELCOME_PHRASE = 'Welcome to DOB NOW, the self-service online tool that enables';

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
        // Tab may still be loading; check remaining matches or retry on next tick.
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
