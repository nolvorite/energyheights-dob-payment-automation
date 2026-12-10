import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';

const ICON_MAP = {
  16: 'icon/favicon.png',
  32: 'icon/favicon.png',
  48: 'icon/favicon.png',
  96: 'icon/favicon.png',
  128: 'icon/favicon.png',
};

export default defineConfig({
  modules: ['@wxt-dev/module-vue'],
  vite: () => ({
    plugins: [tailwindcss()],
  }),
  manifest: () => {
    const appName = import.meta.env.WXT_APP_NAME || 'LL97 Extraction & Payments';
    return {
      name: appName,
      icons: ICON_MAP,
      permissions: ['sidePanel', 'tabs', 'scripting', 'storage'],
      host_permissions: ['https://a810-dobnow.nyc.gov/*', 'https://*.nyc.gov/*', 'https://www3.thepayplace.com/*'],
      action: {
        default_title: `Open ${appName}`,
        default_icon: ICON_MAP,
      },
    };
  },
});
