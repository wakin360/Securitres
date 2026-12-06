// Shared helpers for the real-browser tests: bundle the real React entry points with esbuild
// (Supabase/qrcode replaced by small fakes) and serve them plus a mock /api from Playwright.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const root = fileURLToPath(new URL('../..', import.meta.url));

async function load(name) {
  try { return await import(name); } catch { /* fall through */ }
  try { return require(name); } catch { return null; }
}
export const playwright = await load('playwright');
export const esbuild = await load('esbuild');
export const missingTools = [!playwright && 'playwright', !esbuild && 'esbuild'].filter(Boolean);

export async function buildEntries(entries) {
  const result = await (esbuild.build ?? esbuild.default.build)({
    entryPoints: Object.fromEntries(Object.entries(entries).map(([name, path]) => [name, `${root}${path}`])),
    bundle: true, write: false, outdir: '/out', format: 'esm', jsx: 'automatic',
    loader: { '.css': 'css', '.png': 'dataurl' },
    alias: {
      '@supabase/supabase-js': `${root}tests/browser/fake-supabase-js.js`,
      qrcode: `${root}tests/browser/fake-qrcode.js`,
    },
    define: {
      'import.meta.env.VITE_SUPABASE_URL': '"https://project.supabase.invalid"',
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': '"browser-test-key"',
      'import.meta.env.DEV': 'false',
    },
    logLevel: 'silent',
  });
  return Object.fromEntries(result.outputFiles.map((file) => [file.path.split('/').pop(), file.text]));
}

export function launch() {
  return (playwright.chromium ?? playwright.default.chromium).launch();
}

export function json(route, status, body) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

// pages: { '/path.html': 'bundleName' }, api: async (route, request) => response
export async function openPage(browser, { files, pages, api, fake = {}, url }) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => dialog.accept());
  await page.addInitScript((value) => { window.__SECURITRES_FAKE__ = value; }, fake);
  await page.route('http://app.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/')) return api(route, route.request());
    const asset = path.slice(1);
    if (files[asset] !== undefined) {
      return route.fulfill({ contentType: asset.endsWith('.css') ? 'text/css' : 'text/javascript', body: files[asset] });
    }
    const bundle = pages[path] || pages['/'];
    const css = files[`${bundle}.css`] !== undefined ? `<link rel="stylesheet" href="/${bundle}.css">` : '';
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta charset="utf-8">${css}</head><body><div id="root"></div><script type="module" src="/${bundle}.js"></script></body></html>` });
  });
  await page.route(/^(?!http:\/\/app\.test\/).*/, (route) => route.abort());
  await page.goto(url);
  return { page, errors };
}
