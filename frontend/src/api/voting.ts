/**
 * §5.3 — релей замаскированных строк. Три вызова, и ни один из них не несёт
 * исходную оценку: по проводу идут публичные ключи и замаскированные векторы.
 *
 * Порядок вызовов:
 *   1. `fetchPeerList`   — кто в сессии, какой у кого слот и опубликован ли ключ;
 *   2. `publishPeerKey`  — мой публичный ключ (приватный наружу не уходит);
 *   3. `submitShares`    — единственная отправка: вектор оценок с попарными
 *                          масками. Повтор даёт 409, второй фазы нет.
 *
 * Вывод масок живёт в `src/smpc/*` и вызывается отсюда же по цепочке: этот модуль
 * не знает ни про ECDH, ни про HKDF.
 */

import type {
  PeerList,
  SubmitSharesRequest,
  SubmitSharesResponse,
} from '../types';
import { apiRequest, type RelayAuth } from './client';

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

/**
 * §5.3 `GET /lobbies/{id}/crypto/peers` → справочник слотов и открытых ключей.
 *
 * `auth` задаёт фоновый дозавершитель, работая за другой аккаунт браузера.
 */
export function fetchPeerList(
  lobbyId: number,
  options: { signal?: AbortSignal; auth?: RelayAuth } = {},
): Promise<PeerList> {
  return apiRequest<PeerList>(PEER_KEY_PATH(lobbyId), {
    signal: options.signal,
    auth: options.auth,
  });
}

/**
 * Опубликовать свой ECDH-ключ. Идемпотентно: повторная публикация того же ключа
 * обязана быть безопасна, потому что `useEffect` в StrictMode вызывается дважды.
 */
export function publishPeerKey(
  lobbyId: number,
  request: PublishPeerKeyRequest,
  auth?: RelayAuth,
): Promise<PublishPeerKeyResponse> {
  return apiRequest<PublishPeerKeyResponse>(PEER_KEY_PATH(lobbyId), {
    method: 'POST',
    body: request,
    ...(auth === undefined ? {} : { auth }),
  });
}

/**
 * Единственная отправка. Тело — вектор оценок, к каждой из которых прибавлены
 * попарные маски, плюс (для `ranking_with_ties`) замаскированная поправка `T_k`.
 * Снять маски не может ни сервер, ни другой эксперт: они выведены из ECDH-секретов
 * пар. 409 — expert уже отправлял (повторная отправка невозможна).
 */
export function submitShares(
  lobbyId: number,
  request: SubmitSharesRequest,
  auth?: RelayAuth,
): Promise<SubmitSharesResponse> {
  return apiRequest<SubmitSharesResponse>(`/lobbies/${lobbyId}/submit-shares`, {
    method: 'POST',
    body: request,
    ...(auth === undefined ? {} : { auth }),
  });
}
