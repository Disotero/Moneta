import { defineConfig } from 'vite';

// Tauri ожидает сборку фронтенда в dist/ и обслуживает её в production-режиме.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: {
    target: 'es2022',
  },
});
