/**
 * Типы API — зеркало контракта `docs/architecture.md` §5.
 * Ничего не выдумано: каждое поле соответствует форме из контракта.
 */

// ── Auth (§5.1) ───────────────────────────────────────────────────────────────

export type UserRole = 'owner' | 'expert';

/** `POST /auth/login` → `user`; `GET /auth/me` → `User` (тот же набор + created_at). */
export interface AuthUser {
  id: number;
  username: string;
  role: UserRole;
}

export interface User extends AuthUser {
  created_at: string;
}

export interface LoginRequest {
  username: string;
  password: string;
}

export interface RegisterRequest {
  username: string;
  password: string;
}

export interface LoginResponse {
  access_token: string;
  token_type: 'bearer';
  user: AuthUser;
}

// ── Lobbies (§5.2) ───────────────────────────────────────────────────────────

export const VOTING_TYPES = ['ranking', 'ranking_with_ties', 'scores', 'single_choice'] as const;

export type VotingType = (typeof VOTING_TYPES)[number];

export type LobbyStatus = 'active' | 'completed';

export function isVotingType(value: unknown): value is VotingType {
  return typeof value === 'string' && (VOTING_TYPES as readonly string[]).includes(value);
}

export interface Invitation {
  /** `null` у ссылки без адресата: слот не привязан к конкретному человеку. */
  username: string | null;
  invite_token: string;
  token_used: boolean;
  joined_at: string | null;
  /** Слот выдан без адресата: занясть может любой зарегистрированный. */
  open_slot: boolean;
}

export interface JoinResponse {
  lobby_id: number;
  user_id: number;
}

/**
 * Контакт — сохранённый человек из адресной книги, приглашаемый по `id`.
 *
 * `label` — личная заметка владельца («Иван из логистики»): она делает список
 * читаемым, но принадлежит только владельцу и никуда не отправляется. Хранится
 * вместе с двумя id и датой — оценок в контакте нет и быть не может.
 */
export interface Contact {
  id: number;
  username: string;
  created_at: string;
  label: string | null;
}

/** Тело `PATCH /contacts/{id}`: `null` — снять заметку и показать ник. */
export interface PatchContactRequest {
  label: string | null;
}

/** Статус запроса: сервер хранит его в `friend_requests.status` с CHECK-ограничением. */
export type FriendRequestStatus = 'pending' | 'approved' | 'declined';

/**
 * Запрос в контакты. Ник не доказывает личность — его может занять кто угодно, —
 * поэтому контакт появляется только после того, как адресат сам подтвердил, что это он.
 */
export interface FriendRequest {
  id: number;
  from_user_id: number;
  from_username: string;
  to_user_id: number;
  to_username: string;
  status: FriendRequestStatus;
  created_at: string;
  decided_at: string | null;
  /** Своя пометка отправителя. Адресату она не показывается. */
  label: string | null;
}

/** Тело `POST /friend-requests`: кому писать и как его назвать. Ровно одно из двух. */
export interface SendRequestBody {
  user_id?: number;
  username?: string;
  label?: string | null;
}

/** `GET /friend-requests` — входящие и исходящие одним ответом. */
export interface FriendRequests {
  incoming: FriendRequest[];
  outgoing: FriendRequest[];
}

/** `GET /lobbies` — элемент списка. */
export interface LobbySummary {
  id: number;
  owner_id: number;
  title: string;
  description: string | null;
  voting_type: VotingType;
  experts_required: number;
  status: LobbyStatus;
  /**
   * Только число, а не список альтернатив: `/lobbies` не отдаёт названия.
   *
   * Раньше здесь стояло `alternatives: string[]`, которого в ответе нет, — и
   * `LobbyList` читал `lobby.alternatives.length`, из-за чего страница падала в
   * белый экран у каждого, у кого есть хоть одно лобби. Тип обязан совпадать с
   * проводом: отсутствующее поле должно давать ошибку компиляции, а не падение.
   */
  alternatives_count: number;
  created_at: string;
  completed_at: string | null;
  is_owner: boolean;
  has_voted: boolean;
  /** Слот вызывающего в этом лобби; `null`, если его нет среди приглашённых. */
  my_slot: number | null;
  /**
   * Токен приглашения, пока оно не принято; `null` у принятого и у чужого.
   *
   * Без этого поля приглашение по нику или ID было нерабочим: получатель не видел
   * лобби в списке и не мог открыть ссылку — токен приходилось выспрашивать у
   * владельца.
   */
  invite_token: string | null;
  /** Приглашение принято (`token_used`) — карточка в разделе «Участвую». */
  joined: boolean;
  joined_count: number;
  submitted_count: number;
}

/** `GET /lobbies/{id}` и `POST /lobbies` — детали. `invitations` только для owner. */
export interface LobbyDetail extends LobbySummary {
  /** Названия альтернатив и границы шкалы есть только здесь, не в списке. */
  alternatives: string[];
  score_min: number | null;
  score_max: number | null;
  invitations: Invitation[];
}

export interface CreateLobbyRequest {
  title: string;
  description?: string | null;
  voting_type: VotingType;
  alternatives: string[];
  experts_required: number;
  /** Пригласить по ID — основной способ, см. `InviteRequest`. */
  invited_user_ids?: number[];
  invited_usernames?: string[];
  /** Сколько выдать ссылок без адресата. */
  open_links?: number;
  score_min?: number | null;
  score_max?: number | null;
}

/** Тело `POST /lobbies/{id}/invite`: хотя бы одно из трёх полей должно быть непустым. */
export interface InviteRequest {
  /** Пригласить по внутреннему ID (то, что видно в шапке профиля). */
  user_ids?: number[];
  /** Пригласить по нику — если человек уже известен. */
  usernames?: string[];
  /** Выдать N ссылок без адресата: занясть может любой зарегистрированный. */
  slots?: number;
}

// ── Voting: зашифрованный релей долей (§5.3) ─────────────────────────────────
//
// Инвариант: по проводу идут ТОЛЬКО шифротексты и итоговые суммы столбца.
// Ни типа оценки, ни ранга, ни отдельной доли в этих формах нет и быть не может —
// поэтому здесь нет ни одного поля, которое можно было бы прочитать как оценку.

/** Одна зашифрованная доля, адресованная конкретному слоту. `alt_index = null` — доля T_k. */
export interface ShareBlob {
  alt_index: number | null;
  recipient_slot: number;
  ciphertext: string;
}

/** Зашифрованная доля поправки на неразличимые альтернативы. */
export interface TieShareBlob {
  recipient_slot: number;
  ciphertext: string;
}

/**
 * Фаза 1. Ровно `M·(N−1)` элементов в `shares` и `N−1` в `t_shares`: доли,
 * адресованные собственному слоту, в браузере остаются — сервер их не видит.
 */
export interface SubmitSharesRequest {
  shares: ShareBlob[];
  t_shares?: TieShareBlob[] | null;
}

export interface SubmitSharesResponse {
  submitted: boolean;
  submitted_count: number;
  required: number;
  status: LobbyStatus;
  /** Барьер достигнут: все N экспертов закончили фазу 1, доли заморожены. */
  shares_locked: boolean;
}

/** Один слот группы. `public_key === null`, пока эксперт не опубликовал пару ключей. */
export interface PeerSlotInfo {
  slot_index: number;
  user_id: number;
  username: string;
  public_key: string | null;
}

/** `GET /lobbies/{id}/crypto/peers` — публичный справочник, нужный до начала фазы 1. */
export interface PeerList {
  experts_required: number;
  my_slot: number;
  slots: PeerSlotInfo[];
}

/** Зашифрованная доля, ждущая в инбоксете слота `sender_slot`. */
export interface InboxShare {
  sender_slot: number;
  alt_index: number;
  ciphertext: string;
}

export interface InboxTieShare {
  sender_slot: number;
  ciphertext: string;
}

/** Сколько конвертов должно оказаться в инбоксе, когда барьер достигнут. */
export interface InboxExpectation {
  shares: number;
  t_shares: number;
}

/**
 * `GET /lobbies/{id}/shares/inbox` — только то, что адресовано слоту вызывающего.
 * `locked` — признак барьера; он же служит опросным источником, если WS молчит.
 */
export interface ShareInbox {
  locked: boolean;
  expected: InboxExpectation;
  shares: InboxShare[];
  t_shares: InboxTieShare[];
}

/** Фаза 2: `A_k` — суммы столбца собственного слота, публикуемые открытым текстом. */
export interface PublishAggregateRequest {
  alt_aggregates: number[];
  t_aggregate: number | null;
}

export interface PublishAggregateResponse {
  published: boolean;
  slot_index: number;
  published_count: number;
  required: number;
  status: LobbyStatus;
  completed: boolean;
}

// ── Results (§5.4) ───────────────────────────────────────────────────────────

/** §4.7 / D3: `lower_better` для ranking*, `higher_better` для scores/single_choice. */
export type Direction = 'lower_better' | 'higher_better';

export interface ResultRow {
  index: number;
  name: string;
  total: number;
  borda: number | null;
  position: number;
}

export interface Results {
  lobby_id: number;
  voting_type: VotingType;
  direction: Direction;
  alternatives: string[];
  totals: Record<string, number>;
  borda_scores: Record<string, number> | null;
  concordance_w: number | null;
  methods: string[];
  /** = Σ T_k (D1). Публично: виден всем через W. null, если ничьих не было. */
  tie_correction_sum: number | null;
  ranking: ResultRow[];
  participant_count: number;
  computed_at: string;
}

export interface AuditEntry {
  action: string;
  username: string;
  created_at: string;
}

// ── WebSocket (§5.5) ─────────────────────────────────────────────────────────

export interface LobbyStateEvent {
  type: 'lobby_state';
  lobby_id: number;
  status: LobbyStatus;
  joined_count: number;
  submitted_count: number;
  experts_required: number;
}

export interface VotesUpdatedEvent {
  type: 'votes_updated';
  submitted_count: number;
  required: number;
  status: LobbyStatus;
  completed: boolean;
}

/**
 * Состав участников изменился: кто-то опубликовал публичный ключ.
 * Событие — только сигнал «перечитай `GET /crypto/peers`»: самих ключей по WS
 * не передаётся, поэтому клиент никогда не строит соль шифрования из WS-кадра.
 */
export interface PeersUpdatedEvent {
  type: 'peers_updated';
  joined_count: number;
  published_count: number;
  required: number;
}

/** Барьер достигнут: все доли заморожены, можно читать инбокс и публиковать A_k. */
export interface SharesLockedEvent {
  type: 'shares_locked';
  submitted_count: number;
  required: number;
  status: LobbyStatus;
}

export interface WsErrorEvent {
  type: 'error';
  message: string;
}

export type WsEvent =
  | LobbyStateEvent
  | VotesUpdatedEvent
  | PeersUpdatedEvent
  | SharesLockedEvent
  | WsErrorEvent;

export interface LobbyProgress {
  status: LobbyStatus;
  joined_count: number;
  submitted_count: number;
  experts_required: number;
}

// ── UI-типы (не API) ─────────────────────────────────────────────────────────

/**
 * Черновик оценки, который вёзут компоненты ввода.
 *
 * `T_k` здесь намеренно нет: §4.3 требует считать поправку по итоговым целым
 * рангам, а они появляются только при запечатывании голоса (`VoteShell`), уже
 * после того как компонент ввода отдал черновик.
 */
export interface VoteDraft {
  /** Значение по индексу альтернативы (см. контракт §3.3). */
  values: number[];
  /** true, если ввод осмыслен и его можно запечатать. */
  complete: boolean;
}
