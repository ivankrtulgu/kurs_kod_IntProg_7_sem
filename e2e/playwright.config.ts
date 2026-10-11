import { defineConfig, devices } from '@playwright/test';

/**
 * E2E-конфигурация. Стек поднимается из корня репозитория:
 *   docker compose up -d --build
 * Фронтенд слушает порт 80, nginx проксирует /api -> backend:8000.
 *
 * Все таймауты заданы явно: сценарий завязан на реальный HTTP + WebSocket, и
 * молчаливый дефолтный таймаут превратил бы флаки в «непонятно, где упало».
 * Никаких waitForTimeout в тестах — только ожидание конкретных состояний.
 */
const NAV_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 15_000;
const EXPECT_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 180_000;

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: TEST_TIMEOUT_MS,
  expect: { timeout: EXPECT_TIMEOUT_MS },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost',
    actionTimeout: ACTION_TIMEOUT_MS,
    navigationTimeout: NAV_TIMEOUT_MS,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    locale: 'ru-RU',
  },
  projects: [
    {
      name: 'chromium',
      // `channel: 'chromium'` заставляет headless-режим брать ПОЛНЫЙ chromium из
      // кэша Playwright, а не `chromium-headless-shell`. На этой машине полный
      // chromium-1243 установлен, а headless shell — нет, и его загрузка падает
      // (нет доступа к CDN). Без этого канала тест не стартует вовсе: падает
      // `browserType.launch: Executable doesn't exist ... chrome-headless-shell.exe`.
      // Явный канал делает запуск воспроизводимым и без сети.
      use: { ...devices['Desktop Chrome'], channel: 'chromium' },
    },
  ],
});
