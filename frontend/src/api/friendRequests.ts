import type { FriendRequests, SendRequestBody } from '../types';
import { apiNoContent, apiRequest } from './client';

/**
 * Запросы в контакты — единственный способ получить контакт.
 *
 * Прямого «добавить в контакты» нет и не должно быть: ник может занять кто угодно,
 * поэтому единственная настоящая проверка личности — человек, у которого запрос
 * появился в «Контактах», жмёт «Одобрить». Он же в этот момент появляется и у
 * отправителя, так что приглашать быстро можно с обеих сторон.
 */

/** Неотправленные запросы: входящие (надо решить) и исходящие (ждём ответа). */
export function listFriendRequests(): Promise<FriendRequests> {
  return apiRequest<FriendRequests>('/friend-requests');
}

/** Отправить запрос по ID или по нику. Сервер вернёт 400, если такого человека нет. */
export function sendFriendRequest(body: SendRequestBody): Promise<unknown> {
  return apiRequest('/friend-requests', { method: 'POST', body });
}

/** Одобрить: оба получают друг друга в контактах. */
export function approveFriendRequest(requestId: number): Promise<FriendRequests> {
  return apiRequest<FriendRequests>(`/friend-requests/${requestId}/approve`, { method: 'POST' });
}

/** Отклонить: контактов не будет, но запросить ещё раз можно. */
export function declineFriendRequest(requestId: number): Promise<FriendRequests> {
  return apiRequest<FriendRequests>(`/friend-requests/${requestId}/decline`, { method: 'POST' });
}

/** Отозвать свой запрос, пока он ещё не рассмотрен. */
export function withdrawFriendRequest(requestId: number): Promise<true> {
  return apiNoContent(`/friend-requests/${requestId}`);
}