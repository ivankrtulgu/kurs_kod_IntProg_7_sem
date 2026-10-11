/// <reference types="vite/client" />

interface ImportMetaEnv {
  /**
   * Базовый URL REST-API. По умолчанию `/api` — nginx (docker-compose) и
   * Vite-dev-proxy переписывают `/api/*` на бэкенд (контракт §5).
   */
  readonly VITE_API_BASE_URL?: string;
  /**
   * Базовый URL WebSocket. По умолчанию `<origin>/ws` (контракт §5.5).
   */
  readonly VITE_WS_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
