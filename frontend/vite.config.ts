/// <reference types="vitest" />
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Локальный бэкенд из docker-compose: uvicorn слушает 8000.
 * Переменные окружения здесь не нужны: `@types/node` не входит в зависимости
 * проекта, поэтому вместо `process.env` и `node:url` — литерал.
 * В docker-compose тот же контракт проксирует nginx.
 */
const BACKEND = 'http://localhost:8000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/ws': { target: BACKEND.replace(/^http/, 'ws'), ws: true, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
