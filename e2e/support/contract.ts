/**
 * Контрактные формы ответов, зафиксированные по Pydantic-моделям бэкенда, и
 * точные наборы ключей для проверки формы ответа.
 *
 * Ключи перечислены явно, потому что приватность проверяется сравнением
 * множеств: лишний ключ в `Results` — уже утечка индивидуальной оценки.
 */

export interface AuthUserView {
  readonly id: number;
  readonly username: string;
  readonly role: string;
}

export interface UserPublicView extends AuthUserView {
  readonly created_at: string;
}

export interface TokenResponseView {
  readonly access_token: string;
  readonly token_type: string;
  readonly user: AuthUserView;
}

export interface InvitationView {
  /** `null` у ссылки без адресата: слот выдан без адресата, `user_id IS NULL`. */
  readonly username: string | null;
  readonly invite_token: string;
  readonly token_used: boolean;
  readonly joined_at: string | null;
  readonly open_slot: boolean;
}

export interface JoinResultView {
  readonly lobby_id: number;
  readonly user_id: number;
}

export interface LobbySummaryView {
  readonly id: number;
  readonly owner_id: number;
  readonly title: string;
  readonly description: string | null;
  readonly voting_type: string;
  readonly status: string;
  readonly experts_required: number;
  readonly alternatives_count: number;
  readonly joined_count: number;
  readonly submitted_count: number;
  readonly created_at: string;
  readonly completed_at: string | null;
  readonly is_owner: boolean;
  readonly has_voted: boolean;
  /** Слот вызывающего в этом лобби; `null`, если его нет среди приглашённых. */
  readonly my_slot: number | null;
  /** Одноразовый токен, если лобби пригласило вызывающего и он ещё не вошёл. */
  readonly invite_token: string | null;
  /** `true`, если приглашение вызывающего уже принято. */
  readonly joined: boolean;
}

export interface LobbyDetailView extends LobbySummaryView {
  readonly alternatives: readonly string[];
  readonly score_min: number | null;
  readonly score_max: number | null;
  readonly invitations: readonly InvitationView[];
}

export interface RankingItemView {
  readonly index: number;
  readonly name: string;
  readonly total: number;
  readonly borda: number | null;
  readonly position: number;
}

export interface ResultsView {
  readonly lobby_id: number;
  readonly voting_type: string;
  readonly direction: string;
  readonly alternatives: readonly string[];
  readonly totals: Readonly<Record<string, number>>;
  readonly borda_scores: Readonly<Record<string, number>> | null;
  readonly concordance_w: number | null;
  readonly methods: readonly string[];
  readonly tie_correction_sum: number;
  readonly ranking: readonly RankingItemView[];
  readonly participant_count: number;
  readonly computed_at: string;
}

export interface AuditEntryView {
  readonly action: string;
  readonly username: string;
  readonly created_at: string;
}

export interface LobbyStateEventView {
  readonly type: 'lobby_state';
  readonly lobby_id: number;
  readonly status: string;
  readonly joined_count: number;
  readonly submitted_count: number;
  readonly experts_required: number;
}

export interface VotesUpdatedEventView {
  readonly type: 'votes_updated';
  readonly submitted_count: number;
  readonly required: number;
  readonly status: string;
  readonly completed: boolean;
}

/** Одноразовый кадр: все слоты прислали строку, сервер финализирует сессию. */
export interface SharesLockedEventView {
  readonly type: 'shares_locked';
  readonly lobby_id: number;
  readonly experts_required: number;
  readonly submitted_count: number;
}

export type WsFrameView =
  | LobbyStateEventView
  | VotesUpdatedEventView
  | SharesLockedEventView
  | { readonly type: 'error'; readonly message: string };

// ── Эталонные наборы ключей (docs/architecture.md §5) ──────────────────────────

export const USER_PUBLIC_KEYS = ['id', 'username', 'role', 'created_at'] as const;

export const AUTH_USER_KEYS = ['id', 'username', 'role'] as const;

export const TOKEN_RESPONSE_KEYS = ['access_token', 'token_type', 'user'] as const;

export const INVITATION_KEYS = [
  'username',
  'invite_token',
  'token_used',
  'joined_at',
  'open_slot',
] as const;

export const JOIN_RESULT_KEYS = ['lobby_id', 'user_id'] as const;

export const LOBBY_SUMMARY_KEYS = [
  'id',
  'owner_id',
  'title',
  'description',
  'voting_type',
  'status',
  'experts_required',
  'alternatives_count',
  'joined_count',
  'submitted_count',
  'created_at',
  'completed_at',
  'is_owner',
  'has_voted',
  'my_slot',
  'invite_token',
  'joined',
] as const;

export const LOBBY_DETAIL_KEYS = [
  ...LOBBY_SUMMARY_KEYS,
  'alternatives',
  'score_min',
  'score_max',
  'invitations',
] as const;

export const RANKING_ITEM_KEYS = ['index', 'name', 'total', 'borda', 'position'] as const;

export const RESULTS_KEYS = [
  'lobby_id',
  'voting_type',
  'direction',
  'alternatives',
  'totals',
  'borda_scores',
  'concordance_w',
  'methods',
  'tie_correction_sum',
  'ranking',
  'participant_count',
  'computed_at',
] as const;

export const AUDIT_ENTRY_KEYS = ['action', 'username', 'created_at'] as const;

export const LOBBY_STATE_KEYS = [
  'type',
  'lobby_id',
  'status',
  'joined_count',
  'submitted_count',
  'experts_required',
] as const;

export const VOTES_UPDATED_KEYS = [
  'type',
  'submitted_count',
  'required',
  'status',
  'completed',
] as const;

export const SHARES_LOCKED_KEYS = [
  'type',
  'lobby_id',
  'experts_required',
  'submitted_count',
] as const;

export const WS_ERROR_KEYS = ['type', 'message'] as const;

export const VOTING_TYPES = ['ranking', 'ranking_with_ties', 'scores', 'single_choice'] as const;

export const LOBBY_STATUSES = ['active', 'completed'] as const;

export const AUDIT_ACTIONS = [
  'register',
  'login',
  'create_lobby',
  'invite',
  'join',
  'submit_shares',
] as const;

export function isVotingType(value: string): boolean {
  return (VOTING_TYPES as readonly string[]).includes(value);
}

export function isLobbyStatus(value: string): boolean {
  return (LOBBY_STATUSES as readonly string[]).includes(value);
}
