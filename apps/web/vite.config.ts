import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const apiTarget = env.VITE_API_URL ?? 'http://localhost:4000';

  return {
    plugins: [react()],
    server: {
      port: 5173,
      // Allow all external hosts (e.g., localtunnel, ngrok) for team sharing
      allowedHosts: true,
      // Proxy in dev so the browser sees one origin: cookies and the WS upgrade work without CORS.
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true },
        '/ws': { target: apiTarget, ws: true },
      },
    },
    preview: { port: 4173 },
    build: { outDir: 'dist', sourcemap: true, chunkSizeWarningLimit: 900 },
  };
});