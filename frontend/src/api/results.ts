import type { AuditEntry, Results } from '../types';
import { apiRequest } from './client';

/**
 * §5.4 `GET /lobbies/{id}/results`.
 * 403 — не owner/участник; 409 — лобби ещё не завершено.
 */
export function getResults(lobbyId: number, signal?: AbortSignal): Promise<Results> {
  return apiRequest<Results>(`/lobbies/${lobbyId}/results`, signal ? { signal } : {});
}

/** §5.4 `GET /lobbies/{id}/audit` — только owner (иначе 403). */
export function getAuditLog(lobbyId: number, signal?: AbortSignal): Promise<AuditEntry[]> {
  return apiRequest<AuditEntry[]>(`/lobbies/${lobbyId}/audit`, signal ? { signal } : {});
}
