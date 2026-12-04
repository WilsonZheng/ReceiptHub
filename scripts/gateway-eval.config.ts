import { defineConfig } from '@playwright/test';

// Real-receipt evaluation of AI extraction against the live gateway (not part of verify.sh / CI).
// Runs the app's own lib/extract.ts inside Chromium through the Vite dev server, so PDFs go
// through the real pdf.js rendering and the request comes from an allowed localhost origin.
//   RH_GATEWAY_TOKEN in .env.local (untracked), receipts in ../ReceiptHub-data
//   npm run eval:ai      (extraction accuracy over the data repo)
//   npm run eval:ai:ui   (capture screen on a phone viewport, see gateway-ui.eval.ts)
export default defineConfig({
  testDir: '.',
  testMatch: '*.eval.ts',
  timeout: 60 * 60 * 1000,
  reporter: 'list',
  // EVAL_BASE_URL=https://wilsonzheng.github.io/ReceiptHub/ checks the deployed site (real CORS origin)
  use: {
    baseURL: process.env.EVAL_BASE_URL ?? 'http://localhost:5179/ReceiptHub/',
    serviceWorkers: 'block',
  },
  webServer: {
    command: 'npx vite --port 5179 --strictPort',
    cwd: '..', // webServer runs in this config's folder by default
    port: 5179,
    reuseExistingServer: true,
  },
});
