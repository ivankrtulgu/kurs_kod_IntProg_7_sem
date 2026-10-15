/**
 * Единый fetch-клиент: базовый URL, Bearer-токен, JSON, типизированная ошибка.
 * Все модули `src/api/*` ходят только через `apiRequest`.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly payload: unknown;

  constructor(status: number, message: string, payload: unknown = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  get isForbidden(): boolean {
    return this.status === 403;
  }

  get isConflict(): boolean {
    return this.status === 409;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  /** 422 — нарушение схемы/бизнес-правил на стороне бэкенда. */
  get isUnprocessable(): boolean {
    return this.status === 422;
  }
}

/** Состояние «сети нет» — отдельный код, чтобы UI отличал его от ответа сервера. */
export const NETWORK_ERROR_STATUS = 0;

/**
 * Аутентификация запроса от имени конкретного аккаунта, а не «того, кто сейчас
 * вошёл».
 *
 * Нужна фоновому дозавершителю: он отправляет замаскированные строки за все
 * аккаунты, которыми в этом браузере логинились (см. `store/accountVault`), в том
 * числе когда ни один из них не активен. Без явного токена отправить чужую строку
 * нельзя: сервер кладёт строку в слот того, кем аутентифицирован запрос.
 *
 * `isolate` (внутри `apiRequest`) отделяет такие запросы от глобальной сессии:
 * истёкший или чужой токен из хранилища не должен ронять текущий вход через общий
 * обработчик 401.
 */
export interface RelayAuth {
  readonly token: string;
}

/**
 * Контракт §5: nginx (docker-compose) и Vite-dev-proxy отдают бэкенд под `/api`.
 * Переопределяется `VITE_API_BASE_URL`.
 */
function resolveApiBase(): string {
  const configured = import.meta.env.VITE_API_BASE_URL;
  const base = configured ?? '/api';
  return base.endsWith('/') ? base.slice(0, -1) : base;
}

export const API_BASE = resolveApiBase();

let tokenProvider: () => string | null = () => null;
let unauthorizedHandler: () => void = () => undefined;

/** `store/auth.ts` регистрирует здесь источник токена — без циклического импорта. */
export function setTokenProvider(provider: () => string | null): void {
  tokenProvider = provider;
}

/** Вызывается при любом 401: сессия сбрасывается один раз, без каскада запросов. */
export function setUnauthorizedHandler(handler: () => void): void {
  unauthorizedHandler = handler;
}

interface RequestOptions {
  /** `PUT` используется адресной книгой (`PUT /contacts/{id}`) — идемпотентно. */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Тело запроса; сериализуется в JSON. */
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
  /**
   * Явный аккаунт запроса. Задан — берётся его токен, а глобальный обработчик 401
   * не трогается (`isolate`). Не задан — как раньше: токен из `tokenProvider` и
   * сброс сессии при 401.
   */
  auth?: RelayAuth;
}

function buildUrl(path: string, query: RequestOptions['query']): string {
  const url = `${API_BASE}${path}`;
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    params.append(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

function isJson(contentType: string): boolean {
  return contentType.includes('application/json') || contentType.includes('+json');
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Достаёт человекочитаемое сообщение из тела ошибки FastAPI. */
function extractMessage(status: number, payload: unknown): string {
  const record = asRecord(payload);
  const detail = record?.['detail'];

  if (typeof detail === 'string' && detail.trim() !== '') return detail;

  if (Array.isArray(detail)) {
    const parts = detail
      .map((item) => {
        const entry = asRecord(item);
        const msg = entry?.['msg'];
        const loc = entry?.['loc'];
        const field = Array.isArray(loc) ? String(loc[loc.length - 1] ?? '') : '';
        if (typeof msg !== 'string') return null;
        return field ? `${field}: ${msg}` : msg;
      })
      .filter((part): part is string => part !== null);
    if (parts.length > 0) return parts.join('; ');
  }

  const fallback = record?.['message'];
  if (typeof fallback === 'string' && fallback.trim() !== '') return fallback;

  switch (status) {
    case 400:
      return 'Некорректные данные запроса';
    case 401:
      return 'Требуется аутентификация: войдите заново';
    case 403:
      return 'Доступ запрещён: вы не участвуете в этом лобби';
    case 404:
      return 'Ресурс не найден';
    case 409:
      return 'Конфликт состояния: действие уже выполнено';
    case 422:
      return 'Данные не прошли проверку на сервере';
    default:
      return `Сервер вернул ошибку ${status}`;
  }
}

async function readBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return null;
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (text === '') return null;
  if (!isJson(contentType)) return text;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, query, signal, auth } = options;
  const token = auth?.token ?? tokenProvider();
  const isolated = auth !== undefined;

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token !== null && token !== '') headers['Authorization'] = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let response: Response;
  try {
    response = await fetch(buildUrl(path, query), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw new ApiError(NETWORK_ERROR_STATUS, 'Сервер недоступен: проверьте, что бэкенд запущен', cause);
  }

  const payload = await readBody(response);

  if (!response.ok) {
    const message = extractMessage(response.status, payload);
    // Изолированный запрос (чужой аккаунт из хранилища) не роняет текущий вход:
    // его 401 — проблема только той строки, а не открытой сессии.
    if (response.status === 401 && !isolated) unauthorizedHandler();
    throw new ApiError(response.status, message, payload);
  }

  return payload as T;
}

/**
 * Запрос без тела в ответе (`DELETE` → `204`).
 *
 * Возвращает `true`, а не `void`, и это не перестраховка, а necessity: `readBody`
 * для 204/205 отдаёт `null`, а `useMutation.run` тем же `null` помечает провал. С
 * обычным `Promise<void>` успешный от��ет неотличим от ошибки, поэтому проверка
 * «успех ли это» всегда была ложной — и удалённый контакт оставался на экране до
 * перезагрузки страницы. Здесь успех выражен явно, поэтому `run(...) !== null`
 * означает ровно то, что должен.
 */
export async function apiNoContent(path: string, options: RequestOptions = {}): Promise<true> {
  await apiRequest<null>(path, { ...options, method: 'DELETE' });
  return true;
}

/** Человекочитаемый текст любой ошибки, включая не-ApiError. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return 'Неизвестная ошибка';
}
