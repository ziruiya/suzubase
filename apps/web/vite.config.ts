import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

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
