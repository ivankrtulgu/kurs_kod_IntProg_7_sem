import type {
  CreateLobbyRequest,
  Invitation,
  InviteRequest,
  JoinResponse,
  LobbyDetail,
  LobbySummary,
} from '../types';
import { apiNoContent, apiRequest, type RelayAuth } from './client';

/** §5.2 `GET /lobbies` → лобби, где пользователь owner или участник. */
export function listLobbies(): Promise<LobbySummary[]> {
  return apiRequest<LobbySummary[]>('/lobbies');
}

/** §5.2 `POST /lobbies` → 201 LobbyDetail. */
export function createLobby(request: CreateLobbyRequest): Promise<LobbyDetail> {
  return apiRequest<LobbyDetail>('/lobbies', { method: 'POST', body: request });
}

/**
 * §5.2 `GET /lobbies/{id}` → 200 LobbyDetail | 403 (не owner и не участник).
 *
 * `auth` задаётся фоновым дозавершителем при работе за другой аккаунт браузера.
 */
export function getLobby(lobbyId: number, auth?: RelayAuth): Promise<LobbyDetail> {
  return apiRequest<LobbyDetail>(`/lobbies/${lobbyId}`, auth === undefined ? {} : { auth });
}

/** §5.2 `POST /lobbies/{id}/invite` → 200 Invitation[] (только owner, лобби active). */
export function inviteExperts(lobbyId: number, request: InviteRequest): Promise<Invitation[]> {
  return apiRequest<Invitation[]>(`/lobbies/${lobbyId}/invite`, { method: 'POST', body: request });
}

/** §5.2 `POST /lobbies/{id}/join?token=` → 200 JoinResponse. */
export function joinLobby(lobbyId: number, token: string): Promise<JoinResponse> {
  return apiRequest<JoinResponse>(`/lobbies/${lobbyId}/join`, { method: 'POST', query: { token } });
}

/**
 * Принять приглашение, адресованное текущему аккаунту.
 *
 * Токен не передаётся: сервер находит приглашение сам. Так кнопка «Присоединиться»
 * не может развалиться из-за потерянной ссылки, а токен при этом остаётся
 * одноразовым и не покидает сервер без необходимости.
 */
export function acceptInvitation(lobbyId: number): Promise<JoinResponse> {
  return apiRequest<JoinResponse>(`/lobbies/${lobbyId}/accept-invitation`, { method: 'POST' });
}

/** Отклонить приглашение → 204. Приглашение исчезает из списка. */
export function declineInvitation(lobbyId: number): Promise<true> {
  return apiNoContent(`/lobbies/${lobbyId}/invitation`, { method: 'DELETE' });
}

/** Удалить лобби → 204. Только владелец. */
export function deleteLobby(lobbyId: number): Promise<true> {
  return apiNoContent(`/lobbies/${lobbyId}`, { method: 'DELETE' });
}
