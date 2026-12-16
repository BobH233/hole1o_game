import { defineConfig } from 'vite';

// Dev server and preview proxy same-origin `/ws` to the authoritative game server.
// Default target: ws://127.0.0.1:8080 (override with BH_WS_TARGET if needed).
const wsTarget = process.env.BH_WS_TARGET || 'ws://127.0.0.1:8080';
const wsProxy = {
  '/ws': {
    target: wsTarget,
    ws: true,
    changeOrigin: true,
  },
};

export default defineConfig({
  base: './',
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: wsProxy,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
    proxy: wsProxy,
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1600,
  },
});
