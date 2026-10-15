/**
 * Типизированные обёртки над `APIRequestContext` + строгие парсеры ответов.
 *
 * Каждая функция возвращает проверенную форму: если бэкенд добавит поле или
 * поменяет тип, тест упадёт с точным указанием места, а не с `undefined` через
 * полстраницы спустя. `any` не используется — на входе `unknown`.
 */

import type { APIRequestContext } from '@playwright/test';

import type {
  AuditEntryView,
  AuthUserView,
  InvitationView,
  JoinResultView,
  LobbyDetailView,
  LobbySummaryView,
  ResultsView,
  RankingItemView,
  TokenResponseView,
  UserPublicView,
} from './contract';
import {
  AUDIT_ENTRY_KEYS,
  AUTH_USER_KEYS,
  INVITATION_KEYS,
  JOIN_RESULT_KEYS,
  LOBBY_DETAIL_KEYS,
  LOBBY_SUMMARY_KEYS,
  RANKING_ITEM_KEYS,
  RESULTS_KEYS,
  TOKEN_RESPONSE_KEYS,
  USER_PUBLIC_KEYS,
} from './contract';
import {
  expectExactArrayKeys,
  expectExactKeys,
  requireBoolean,
  requireInteger,
  requireIntMap,
  requireList,
  requireNullableInteger,
  requireNullableNumber,
  requireNullableString,
  requireRecord,
  requireString,
  requireStringArray,
  parseIntMap,
} from './json';

const API = '/api';

// ── Парсеры ───────────────────────────────────────────────────────────────────

export function parseAuthUser(value: unknown, context: string): AuthUserView {
  const source = requireRecord(value, context);
  expectExactKeys(source, AUTH_USER_KEYS, context);
  return {
    id: requireInteger(source, 'id', context),
    username: requireString(source, 'username', context),
    role: requireString(source, 'role', context),
  };
}

export function parseUserPublic(value: unknown, context: string): UserPublicView {
  const source = requireRecord(value, context);
  expectExactKeys(source, USER_PUBLIC_KEYS, context);
  return {
    id: requireInteger(source, 'id', context),
    username: requireString(source, 'username', context),
    role: requireString(source, 'role', context),
    created_at: requireString(source, 'created_at', context),
  };
}

export function parseTokenResponse(value: unknown, context: string): TokenResponseView {
  const source = requireRecord(value, context);
  expectExactKeys(source, TOKEN_RESPONSE_KEYS, context);
  return {
    access_token: requireString(source, 'access_token', context),
    token_type: requireString(source, 'token_type', context),
    user: parseAuthUser(source['user'], `${context}.user`),
  };
}

export function parseInvitation(value: unknown, context: string): InvitationView {
  const source = requireRecord(value, context);
  expectExactKeys(source, INVITATION_KEYS, context);
  // `username: null` — не ошибка формы, а признак слота без адресата: сервер
  // отдаёт `null`, потому что в `lobby_participants` у такой строки `user_id IS
  // NULL`. Поэтому null обязан быть допустим ровно тогда, когда `open_slot` истина,
  // и проверка этой пары ложится сюда, а не на конкретный сценарий.
  const open_slot = requireBoolean(source, 'open_slot', context);
  const username = requireNullableString(source, 'username', context);
  if (open_slot !== (username === null)) {
    throw new Error(
      `${context}: open_slot=${String(open_slot)} не согласуется с username=${String(username)}`,
    );
  }
  return {
    username,
    invite_token: requireString(source, 'invite_token', context),
    token_used: requireBoolean(source, 'token_used', context),
    joined_at: requireNullableString(source, 'joined_at', context),
    open_slot,
  };
}

export function parseInvitationList(value: unknown, context: string): InvitationView[] {
  return requireList(value, context).map((item, index) =>
    parseInvitation(item, `${context}[${index}]`),
  );
}

export function parseJoinResult(value: unknown, context: string): JoinResultView {
  const source = requireRecord(value, context);
  expectExactKeys(source, JOIN_RESULT_KEYS, context);
  return {
    lobby_id: requireInteger(source, 'lobby_id', context),
    user_id: requireInteger(source, 'user_id', context),
  };
}

function parseLobbySummaryFields(
  source: Record<string, unknown>,
  context: string,
): LobbySummaryView {
  return {
    id: requireInteger(source, 'id', context),
    owner_id: requireInteger(source, 'owner_id', context),
    title: requireString(source, 'title', context),
    description: requireNullableString(source, 'description', context),
    voting_type: requireString(source, 'voting_type', context),
    status: requireString(source, 'status', context),
    experts_required: requireInteger(source, 'experts_required', context),
    alternatives_count: requireInteger(source, 'alternatives_count', context),
    joined_count: requireInteger(source, 'joined_count', context),
    submitted_count: requireInteger(source, 'submitted_count', context),
    created_at: requireString(source, 'created_at', context),
    completed_at: requireNullableString(source, 'completed_at', context),
    is_owner: requireBoolean(source, 'is_owner', context),
    has_voted: requireBoolean(source, 'has_voted', context),
    my_slot: requireNullableInteger(source, 'my_slot', context),
    invite_token: requireNullableString(source, 'invite_token', context),
    joined: requireBoolean(source, 'joined', context),
  };
}

export function parseLobbySummary(value: unknown, context: string): LobbySummaryView {
  const source = requireRecord(value, context);
  expectExactKeys(source, LOBBY_SUMMARY_KEYS, context);
  return parseLobbySummaryFields(source, context);
}

export function parseLobbySummaryList(value: unknown, context: string): LobbySummaryView[] {
  return requireList(value, context).map((item, index) =>
    parseLobbySummary(item, `${context}[${index}]`),
  );
}

export function parseLobbyDetail(value: unknown, context: string): LobbyDetailView {
  const source = requireRecord(value, context);
  expectExactKeys(source, LOBBY_DETAIL_KEYS, context);
  return {
    ...parseLobbySummaryFields(source, context),
    alternatives: requireStringArray(source, 'alternatives', context),
    score_min: requireNullableNumber(source, 'score_min', context),
    score_max: requireNullableNumber(source, 'score_max', context),
    invitations: parseInvitationList(source['invitations'], `${context}.invitations`),
  };
}

function parseRankingItem(value: unknown, context: string): RankingItemView {
  const source = requireRecord(value, context);
  expectExactKeys(source, RANKING_ITEM_KEYS, context);
  return {
    index: requireInteger(source, 'index', context),
    name: requireString(source, 'name', context),
    total: requireInteger(source, 'total', context),
    borda: requireNullableNumber(source, 'borda', context),
    position: requireInteger(source, 'position', context),
  };
}

export function parseResults(value: unknown, context: string): ResultsView {
  const source = requireRecord(value, context);
  expectExactKeys(source, RESULTS_KEYS, context);
  return {
    lobby_id: requireInteger(source, 'lobby_id', context),
    voting_type: requireString(source, 'voting_type', context),
    direction: requireString(source, 'direction', context),
    alternatives: requireStringArray(source, 'alternatives', context),
    totals: requireIntMap(source, 'totals', context),
    borda_scores: parseNullableIntMap(source['borda_scores'], `${context}.borda_scores`),
    concordance_w: requireNullableNumber(source, 'concordance_w', context),
    methods: requireStringArray(source, 'methods', context),
    tie_correction_sum: requireInteger(source, 'tie_correction_sum', context),
    ranking: requireList(source['ranking'], `${context}.ranking`).map((item, index) =>
      parseRankingItem(item, `${context}.ranking[${index}]`),
    ),
    participant_count: requireInteger(source, 'participant_count', context),
    computed_at: requireString(source, 'computed_at', context),
  };
}

export function parseAuditEntries(value: unknown, context: string): AuditEntryView[] {
  const items = requireList(value, context);
  expectExactArrayKeys(items, AUDIT_ENTRY_KEYS, context);
  return items.map((item, index) => {
    const entry = requireRecord(item, `${context}[${index}]`);
    return {
      action: requireString(entry, 'action', `${context}[${index}]`),
      username: requireString(entry, 'username', `${context}[${index}]`),
      created_at: requireString(entry, 'created_at', `${context}[${index}]`),
    };
  });
}

/** `dict[str, int] | null` — `borda_scores` в `Results`. */
function parseNullableIntMap(value: unknown, context: string): Record<string, number> | null {
  if (value === null) return null;
  return parseIntMap(value, context);
}

// ── HTTP-слой ─────────────────────────────────────────────────────────────────

export interface RawResponse {
  readonly status: number;
  readonly body: unknown;
}

interface CallOptions {
  readonly token?: string;
  readonly data?: unknown;
  readonly query?: Record<string, string>;
}

async function readBody(response: Awaited<ReturnType<APIRequestContext['fetch']>>): Promise<unknown> {
  const text = await response.text();
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`[${response.url()}] ответ не является JSON: ${text.slice(0, 200)}`);
  }
}

/** Ошибки наружу не пробрасываются: тесты сами решают, что значит тот или иной код. */
export async function call(
  request: APIRequestContext,
  method: 'GET' | 'POST',
  path: string,
  options: CallOptions = {},
): Promise<RawResponse> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.token !== undefined) headers['Authorization'] = `Bearer ${options.token}`;
  const response = await request.fetch(`${API}${path}`, {
    method,
    headers,
    ...(options.data === undefined ? {} : { data: options.data }),
    ...(options.query === undefined ? {} : { params: options.query }),
    failOnStatusCode: false,
  });
  return { status: response.status(), body: await readBody(response) };
}

function expectStatus(response: RawResponse, expected: number, context: string): unknown {
  if (response.status !== expected) {
    const detail = JSON.stringify(response.body) ?? '<пусто>';
    throw new Error(`[${context}] ожидался статус ${expected}, получен ${response.status}: ${detail.slice(0, 300)}`);
  }
  return response.body;
}

// ── Эндпоинты ─────────────────────────────────────────────────────────────────

export async function registerUser(
  request: APIRequestContext,
  username: string,
  password: string,
): Promise<UserPublicView> {
  const context = 'POST /api/auth/register';
  const body = expectStatus(
    await call(request, 'POST', '/auth/register', { data: { username, password } }),
    201,
    context,
  );
  return parseUserPublic(body, context);
}

export async function loginUser(
  request: APIRequestContext,
  username: string,
  password: string,
): Promise<TokenResponseView> {
  const context = 'POST /api/auth/login';
  const body = expectStatus(
    await call(request, 'POST', '/auth/login', { data: { username, password } }),
    200,
    context,
  );
  return parseTokenResponse(body, context);
}

export async function meUser(
  request: APIRequestContext,
  token: string,
): Promise<UserPublicView> {
  const context = 'GET /api/auth/me';
  const body = expectStatus(await call(request, 'GET', '/auth/me', { token }), 200, context);
  return parseUserPublic(body, context);
}

export interface CreateLobbyPayload {
  readonly title: string;
  readonly description: string | null;
  readonly voting_type: string;
  readonly alternatives: readonly string[];
  readonly experts_required: number;
  /** Приглашение по ID — основной путь. */
  readonly invited_user_ids?: readonly number[];
  readonly invited_usernames?: readonly string[];
  /** Ссылки без адресата: слоты, которые займёт любой зарегистрированный. */
  readonly open_links?: number;
}

export async function createLobby(
  request: APIRequestContext,
  token: string,
  payload: CreateLobbyPayload,
): Promise<LobbyDetailView> {
  const context = 'POST /api/lobbies';
  const body = expectStatus(
    await call(request, 'POST', '/lobbies', { token, data: payload }),
    201,
    context,
  );
  return parseLobbyDetail(body, context);
}

export async function listLobbies(
  request: APIRequestContext,
  token: string,
): Promise<LobbySummaryView[]> {
  const context = 'GET /api/lobbies';
  const body = expectStatus(await call(request, 'GET', '/lobbies', { token }), 200, context);
  return parseLobbySummaryList(body, context);
}

export async function getLobby(
  request: APIRequestContext,
  token: string,
  lobbyId: number,
): Promise<LobbyDetailView> {
  const context = `GET /api/lobbies/${lobbyId}`;
  const body = expectStatus(
    await call(request, 'GET', `/lobbies/${lobbyId}`, { token }),
    200,
    context,
  );
  return parseLobbyDetail(body, context);
}

export async function joinLobby(
  request: APIRequestContext,
  token: string,
  lobbyId: number,
  inviteToken: string,
): Promise<JoinResultView> {
  const context = `POST /api/lobbies/${lobbyId}/join`;
  const body = expectStatus(
    await call(request, 'POST', `/lobbies/${lobbyId}/join`, { token, query: { token: inviteToken } }),
    200,
    context,
  );
  return parseJoinResult(body, context);
}

/**
 * Тело приглашения: ID, ники или ссылки без адресата — любую смесь.
 * Хотя бы одно поле должно быть непустым, иначе сервер отвечает 400.
 */
export interface InvitePayload {
  readonly user_ids?: readonly number[];
  readonly usernames?: readonly string[];
  readonly slots?: number;
}

export async function inviteExperts(
  request: APIRequestContext,
  token: string,
  lobbyId: number,
  invitees: InvitePayload,
): Promise<InvitationView[]> {
  const context = `POST /api/lobbies/${lobbyId}/invite`;
  const body = expectStatus(
    await call(request, 'POST', `/lobbies/${lobbyId}/invite`, { token, data: invitees }),
    200,
    context,
  );
  return parseInvitationList(body, context);
}

export async function getResults(
  request: APIRequestContext,
  token: string,
  lobbyId: number,
): Promise<ResultsView> {
  const context = `GET /api/lobbies/${lobbyId}/results`;
  const body = expectStatus(
    await call(request, 'GET', `/lobbies/${lobbyId}/results`, { token }),
    200,
    context,
  );
  return parseResults(body, context);
}

export async function getAudit(
  request: APIRequestContext,
  token: string,
  lobbyId: number,
): Promise<AuditEntryView[]> {
  const context = `GET /api/lobbies/${lobbyId}/audit`;
  const body = expectStatus(
    await call(request, 'GET', `/lobbies/${lobbyId}/audit`, { token }),
    200,
    context,
  );
  return parseAuditEntries(body, context);
}

/** Сырой ответ — нужен для проверок приватности по «как есть», без разбора. */
export async function getResultsRaw(
  request: APIRequestContext,
  token: string,
  lobbyId: number,
): Promise<RawResponse> {
  return call(request, 'GET', `/lobbies/${lobbyId}/results`, { token });
}

export async function getLobbyRaw(
  request: APIRequestContext,
  token: string,
  lobbyId: number,
): Promise<RawResponse> {
  return call(request, 'GET', `/lobbies/${lobbyId}`, { token });
}

export async function getAuditRaw(
  request: APIRequestContext,
  token: string,
  lobbyId: number,
): Promise<RawResponse> {
  return call(request, 'GET', `/lobbies/${lobbyId}/audit`, { token });
}
