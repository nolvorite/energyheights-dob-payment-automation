import { browser as ll97Browser } from 'wxt/browser';
export default defineBackground(() => {
  ll97Browser.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => console.error('Could not configure the side panel.'));
  console.log('Hello background!', { id: browser.runtime.id });
});
