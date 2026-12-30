import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// D8 (P-07): the product version comes from the root package.json
// only -- the same source the API /health endpoint reports.
const appVersion = (JSON.parse(readFileSync(
  fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')) as { version: string }).version;

const proxy = {
  '/api': {
    target: process.env.SUZUBASE_API_ORIGIN ?? 'http://127.0.0.1:3000',
    rewrite: (path: string) => path.replace(/^\/api(?=\/|$)/, ''),
  },
};
const previewAllowedHosts = [...new Set((process.env.SUZUBASE_PREVIEW_ALLOWED_HOSTS ?? '')
  .split(',').map((host) => host.trim().toLowerCase()).filter(Boolean))];
if (previewAllowedHosts.some((host) => host === '*' || host.includes('*') || host.startsWith('.'))) {
  throw new Error('SUZUBASE_PREVIEW_ALLOWED_HOSTS must list exact hosts; wildcard hosts are not allowed');
}
export default defineConfig(({ isPreview }) => {
  if (isPreview && previewAllowedHosts.length === 0) {
    throw new Error('SUZUBASE_PREVIEW_ALLOWED_HOSTS must list the exact hosts permitted by Vite preview');
  }
  return {
    define: { __SUZUBASE_VERSION__: JSON.stringify(appVersion) },
    resolve: { alias: { '@suzubase/shared-types': fileURLToPath(new URL('../../packages/shared-types/src/index.ts', import.meta.url)) } },
    server: { proxy },
    preview: { proxy, allowedHosts: previewAllowedHosts },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.replace(/\\/g, '/').match(/node_modules\/(react|react-dom|scheduler)\//)) return 'vendor-react';
          },
        },
      },
    },
  };
});
