/**
 * §5.3 — релей зашифрованных долей. Пять вызовов, и ни один из них не несёт
 * оценку: по проводу идут публичные ключи, шифротексты и суммы столбца слота.
 *
 * Порядок вызовов:
 *   1. `fetchPeerList`   — кто в сессии, какой у кого слот и опубликован ли ключ;
 *   2. `publishPeerKey`  — мой публичный ключ (приватный наружу не уходит);
 *   3. `submitShares`    — фаза 1: шифротексты, адресованные чужим слотам;
 *   4. `fetchShareInbox` — фаза 2: конверты, адресованные моему слоту, + флаг барьера;
 *   5. `publishAggregate`— фаза 2: моя сумма столбца A_k.
 *
 * Шифрование и разбиение секрета живут в `src/smpc/*` и вызываются отсюда же
 * по цепочке: этот модуль не знает ни про ECDH, ни про AES-GCM.
 */

import type {
  PeerList,
  PublishAggregateRequest,
  PublishAggregateResponse,
  ShareInbox,
  SubmitSharesRequest,
  SubmitSharesResponse,
} from '../types';
import { apiRequest } from './client';

/**
 * Публикация своего открытого ключа. Путь — единственное место, где пришлось
 * догадываться о контракте: ТЗ перечисляет `GET /lobbies/{id}/crypto/peers`,
 * но публиковать ключ must где-то, и коллекция `crypto/peers` — естественное
 * продолжение того же GET. Схема тела — `{ "public_key": "<base64>" }`.
 *
 * Если бэкенд выберет другой путь, правка локальная: см. `PEER_KEY_PATH`.
 */
const PEER_KEY_PATH = (lobbyId: number): string => `/lobbies/${lobbyId}/crypto/peers`;

export interface PublishPeerKeyRequest {
  public_key: string;
}

/** Ответ на публикацию ключа: сервер возвращает актуальный справочник. */
export type PublishPeerKeyResponse = PeerList;

/** §5.3 `GET /lobbies/{id}/crypto/peers` → справочник слотов и открытых ключей. */
export function fetchPeerList(lobbyId: number, signal?: AbortSignal): Promise<PeerList> {
  return apiRequest<PeerList>(PEER_KEY_PATH(lobbyId), signal ? { signal } : {});
}

/**
 * Опубликовать свой ECDH-ключ. Идемпотентно: повторная публикация того же ключа
 * обязана быть безопасна, потому что `useEffect` в StrictMode вызывается дважды.
 */
export function publishPeerKey(
  lobbyId: number,
  request: PublishPeerKeyRequest,
): Promise<PublishPeerKeyResponse> {
  return apiRequest<PublishPeerKeyResponse>(PEER_KEY_PATH(lobbyId), {
    method: 'POST',
    body: request,
  });
}

/**
 * Фаза 1. Тело — ровно `M·(N−1)` шифротекстов и `N−1` шифротекстов поправки.
 * Своя доля в слоте `my_slot` остаётся в браузере и сюда не попадает.
 * 409 — expert уже отправлял фазу 1 (повторная отправка невозможна).
 */
export function submitShares(
  lobbyId: number,
  request: SubmitSharesRequest,
): Promise<SubmitSharesResponse> {
  return apiRequest<SubmitSharesResponse>(`/lobbies/${lobbyId}/submit-shares`, {
    method: 'POST',
    body: request,
  });
}

/**
 * Фаза 2, чтение. Возвращает только конверты, адресованные слоту вызывающего,
 * и флаг `locked` — он же работает опросным признаком барьера, если WS молчит.
 */
export function fetchShareInbox(lobbyId: number, signal?: AbortSignal): Promise<ShareInbox> {
  return apiRequest<ShareInbox>(`/lobbies/${lobbyId}/shares/inbox`, signal ? { signal } : {});
}

/**
 * Фаза 2, публикация. `alt_aggregates[j] = A_k[j]` — сумма столбца слота, а не
 * оценка эксперта: `Σ_k A_k = Σ_i v_i` сходится на сервере, но `A_k` ничего
 * не раскрывает отдельно. 409 — слот уже опубликовал свою сумму.
 */
export function publishAggregate(
  lobbyId: number,
  request: PublishAggregateRequest,
): Promise<PublishAggregateResponse> {
  return apiRequest<PublishAggregateResponse>(`/lobbies/${lobbyId}/publish-aggregate`, {
    method: 'POST',
    body: request,
  });
}
