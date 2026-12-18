import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import { loadEnv } from 'vite';

const ICON_MAP = {
  16: 'icon/favicon.png',
  32: 'icon/favicon.png',
  48: 'icon/favicon.png',
  96: 'icon/favicon.png',
  128: 'icon/favicon.png',
};

export default defineConfig({
  modules: ['@wxt-dev/module-vue'],
  // Don't open a new browser on `npm run dev`. Load .output/chrome-mv3-dev once with "Load unpacked"
  // in your own Chrome instead (your sign-ins stay). After a dev restart, the dev build reloads itself (background.ts).
  webExt: { disabled: true },
  vite: () => ({
    plugins: [tailwindcss()],
    // Expose SPREADSHEET_* vars (e.g. SPREADSHEET_ENDPOINT) to the extension code, alongside WXT_*.
    envPrefix: ['VITE_', 'WXT_', 'SPREADSHEET_'],
  }),
  manifest: ({ mode }) => {
    const appName = import.meta.env.WXT_APP_NAME || 'LL97 Extraction And Payments';

    // Let the side panel call the spreadsheet API: add its origin to host_permissions.
    const env = loadEnv(mode, process.cwd(), '');
    const extraHosts: string[] = [];
    try {
      if (env.SPREADSHEET_ENDPOINT) extraHosts.push(new URL(env.SPREADSHEET_ENDPOINT).origin + '/*');
    } catch {
      console.warn('SPREADSHEET_ENDPOINT is not a valid URL:', env.SPREADSHEET_ENDPOINT);
    }
    return {
      name: appName,
      icons: ICON_MAP,
      permissions: ['sidePanel', 'tabs', 'scripting', 'storage'],
      host_permissions: [
        'https://a810-dobnow.nyc.gov/*',
        'https://*.nyc.gov/*',
        'https://www3.thepayplace.com/*',
        ...extraHosts,
      ],
      action: {
        default_title: `Open ${appName}`,
        default_icon: ICON_MAP,
      },
    };
  },
});
