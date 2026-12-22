import { rmSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'QOIMA_');
  return {
    // Model reference sheets (49 MB) are for the asset stand, which is a dev page and not part of the build.
    plugins: [vue(), { name: 'drop-references', apply: 'build', closeBundle: () => rmSync(fileURLToPath(new URL('./dist/references', import.meta.url)), { recursive: true, force: true }) }],
    build: {
      rollupOptions: {
        input: {
          main: fileURLToPath(new URL('./index.html', import.meta.url)),
          twinV3: fileURLToPath(new URL('./twin-v3.html', import.meta.url)),
          homeV3: fileURLToPath(new URL('./home-v3.html', import.meta.url)),
          heavyInboundV3: fileURLToPath(new URL('./heavy-inbound-v3.html', import.meta.url)),
          scenarioV3: fileURLToPath(new URL('./scenario-v3.html', import.meta.url)),
          builderV3: fileURLToPath(new URL('./builder-v3.html', import.meta.url)),
          factV3: fileURLToPath(new URL('./fact-v3.html', import.meta.url)),
          kpiV3: fileURLToPath(new URL('./kpi-v3.html', import.meta.url)),
          advisoryV3: fileURLToPath(new URL('./advisory-v3.html', import.meta.url)),
          loginV3: fileURLToPath(new URL('./login-v3.html', import.meta.url)),
        },
      },
    },
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      fs: { allow: [fileURLToPath(new URL('..', import.meta.url))] },
      proxy: { '/api': { target: env.QOIMA_API_TARGET || 'http://127.0.0.1:8000' } },
    },
    preview: { host: '127.0.0.1', port: 4173, strictPort: true },
  };
});
