import { fileURLToPath, URL } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'QOIMA_');
  return {
    plugins: [vue()],
    build: {
      rollupOptions: {
        input: {
          nativePairV3: fileURLToPath(new URL('./native-pair-v3.html', import.meta.url)),
          main: fileURLToPath(new URL('./index.html', import.meta.url)),
          standV3: fileURLToPath(new URL('./stand-v3.html', import.meta.url)),
          staffV3: fileURLToPath(new URL('./staff-v3.html', import.meta.url)),
          skillsV3: fileURLToPath(new URL('./skills-v3.html', import.meta.url)),
          warehouseV3: fileURLToPath(new URL('./warehouse-v3.html', import.meta.url)),
          twinV3: fileURLToPath(new URL('./twin-v3.html', import.meta.url)),
          homeV3: fileURLToPath(new URL('./home-v3.html', import.meta.url)),
          motionV3: fileURLToPath(new URL('./motion-v3.html', import.meta.url)),
          originalCartV3: fileURLToPath(new URL('./original-cart-v3.html', import.meta.url)),
          longMotionV3: fileURLToPath(new URL('./long-motion-v3.html', import.meta.url)),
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
