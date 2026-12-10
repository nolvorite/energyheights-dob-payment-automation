import { defineConfig } from 'wxt';

// See https://wxt.dev/api/reference/wxt/interfaces/inlineconfig.html
export default defineConfig({
  manifest: {
    permissions: ['sidePanel'],
    action: {
      default_title: 'Open EnergiDash',
    },
  },
  modules: ['@wxt-dev/module-vue'],
});
