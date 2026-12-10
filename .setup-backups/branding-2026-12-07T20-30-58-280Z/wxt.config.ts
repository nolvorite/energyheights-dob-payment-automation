import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'wxt';

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
  vite: () => ({
    plugins: [tailwindcss()],
  }),
  manifest: {
    permissions: ['sidePanel', 'tabs', 'scripting'],
    host_permissions: ['https://a810-dobnow.nyc.gov/*'],
    action: {
      default_title: 'Open EnergiDash',
    },
  },
  modules: ['@wxt-dev/module-vue'],
});
