import type {
  CreateLobbyRequest,
  Invitation,
  InviteRequest,
  JoinResponse,
  LobbyDetail,
  LobbySummary,
} from '../types';
import { apiRequest } from './client';

/** §5.2 `GET /lobbies` → лобби, где пользователь owner или участник. */
export function listLobbies(): Promise<LobbySummary[]> {
  return apiRequest<LobbySummary[]>('/lobbies');
}

/** §5.2 `POST /lobbies` → 201 LobbyDetail. */
export function createLobby(request: CreateLobbyRequest): Promise<LobbyDetail> {
  return apiRequest<LobbyDetail>('/lobbies', { method: 'POST', body: request });
}

/** §5.2 `GET /lobbies/{id}` → 200 LobbyDetail | 403 (не owner и не участник). */
export function getLobby(lobbyId: number): Promise<LobbyDetail> {
  return apiRequest<LobbyDetail>(`/lobbies/${lobbyId}`);
}

/** §5.2 `POST /lobbies/{id}/invite` → 200 Invitation[] (только owner, лобби active). */
export function inviteExperts(lobbyId: number, request: InviteRequest): Promise<Invitation[]> {
  return apiRequest<Invitation[]>(`/lobbies/${lobbyId}/invite`, { method: 'POST', body: request });
}

/** §5.2 `POST /lobbies/{id}/join?token=` → 200 JoinResponse. */
export function joinLobby(lobbyId: number, token: string): Promise<JoinResponse> {
  return apiRequest<JoinResponse>(`/lobbies/${lobbyId}/join`, { method: 'POST', query: { token } });
}
