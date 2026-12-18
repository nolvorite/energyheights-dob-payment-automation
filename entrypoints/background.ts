import { browser as ll97Browser } from 'wxt/browser';

/** Address of `npm run dev` (WXT's default port). */
const DEV_SERVER_URL = 'http://localhost:3000/';

export default defineBackground(() => {
  ll97Browser.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => console.error('Could not configure the side panel.'));
  console.log('Hello background!', { id: browser.runtime.id });

  // Dev builds only: when `npm run dev` is restarted, reload the extension by itself (no Alt+R needed).
  if (import.meta.env.DEV) reloadWhenDevServerRestarts();
});

/** Checks every second whether `npm run dev` is reachable. When it stops and comes back, the extension reloads. */
function reloadWhenDevServerRestarts() {
  let serverWasDown = false;
  let reloading = false;
  setInterval(async () => {
    // Calling an extension API keeps this dev-only service worker awake, so the check keeps running.
    ll97Browser.runtime.getPlatformInfo().catch(() => {});
    if (reloading) return;
    try {
      // no-cors: any answer means the server is up; a network error means it is down.
      await fetch(DEV_SERVER_URL, { mode: 'no-cors', cache: 'no-store' });
      if (serverWasDown) {
        reloading = true;
        // Give the new build a moment to finish writing its files, then reload.
        setTimeout(() => ll97Browser.runtime.reload(), 3000);
      }
    } catch {
      serverWasDown = true;
    }
  }, 1000);
}
