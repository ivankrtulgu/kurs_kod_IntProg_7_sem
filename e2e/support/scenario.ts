/**
 * Общая подготовка сценария: 1 владелец + 3 эксперта, лобби типа `ranking`.
 *
 * Подготовка идёт через API (`request` не разделяет cookie/localStorage с
 * `page`), а сам ввод оценок — через UI в отдельных `BrowserContext`: так
 * проверяется ровно тот сценарий, который описан в ТЗ, и при этом не приходится
 * кликать по формам регистрации четыре раза ради скорости.
 *
 * Все ожидаемые числа считаются здесь, независимо от бэкенда (`support/math.ts`).
 */

import type { APIRequestContext } from '@playwright/test';

import type { LobbyDetailView } from './contract';
import { bordaReference, kendallWReference, rankTotals, rankingReference } from './math';
import { createCredentials, type UserCredentials, uniqueLobbyTitle } from './names';
import { createLobby, loginUser, registerUser } from './api';

export const ALTERNATIVES = [
  'Альтернатива А',
  'Альтернатива Б',
  'Альтернатива В',
  'Альтернатива Г',
] as const;

export const EXPERTS_REQUIRED = 3;

/** Ранги по индексам альтернатив: [А, Б, В, Г]. */
export const RANK_VECTORS: readonly (readonly number[])[] = [
  [1, 2, 3, 4],
  [2, 1, 3, 4],
  [1, 2, 4, 3],
];

export interface ScenarioUser {
  readonly credentials: UserCredentials;
  readonly id: number;
  readonly token: string;
}

export interface Scenario {
  readonly lobby: LobbyDetailView;
  readonly lobbyId: number;
  readonly owner: ScenarioUser;
  readonly experts: readonly ScenarioUser[];
  /** username → одноразовый токен, ровно в порядке приглашений. */
  readonly tokensByUsername: Readonly<Record<string, string>>;
  readonly alternatives: readonly string[];
  readonly expertsRequired: number;
  readonly rankVectors: readonly (readonly number[])[];
  readonly expectedTotals: readonly number[];
  readonly expectedBorda: readonly number[];
  readonly expectedW: number | null;
  readonly expectedOrder: readonly string[];
}

/**
 * Порядок строк, который эксперт должен увидеть, чтобы получить свой вектор.
 *
 * `vector[i]` — ранг (1..n) альтернативы `alternatives[i]`, а в `RankingInput`
 * ранг равен позиции в списке, поэтому альтернатива `i` должна стоять на месте
 * `rank - 1`. Это обратная перестановка: результат индексируется позицией, а не
 * номером альтернативы. Проверки снизу отсекают вектор, который не является
 * перестановкой, — иначе «молчаливая» перестановка дала бы чужой ранг.
 */
export function orderForVector(
  vector: readonly number[],
  alternatives: readonly string[],
): readonly string[] {
  if (vector.length !== alternatives.length) {
    throw new Error(
      `orderForVector: вектор рангов длиной ${vector.length}, а альтернатив ${alternatives.length}`,
    );
  }
  const byPosition = new Array<string | undefined>(alternatives.length);
  vector.forEach((rank, index) => {
    const name = alternatives[index];
    if (name === undefined) throw new Error(`orderForVector: нет альтернативы с индексом ${index}`);
    const position = rank - 1;
    if (!Number.isInteger(position) || position < 0 || position >= alternatives.length) {
      throw new Error(
        `orderForVector: ранг ${rank} альтернативы «${name}» вне диапазона 1..${alternatives.length}`,
      );
    }
    if (byPosition[position] !== undefined) {
      throw new Error(`orderForVector: место ${rank} занято дважды — ранги не перестановка`);
    }
    byPosition[position] = name;
  });
  const order: string[] = [];
  for (let position = 0; position < byPosition.length; position += 1) {
    const name = byPosition[position];
    if (name === undefined) {
      throw new Error('orderForVector: вектор рангов не покрывает все позиции');
    }
    order.push(name);
  }
  return order;
}

export function tokenFor(scenario: Scenario, username: string): string {
  const token = scenario.tokensByUsername[username];
  if (token === undefined || token === '') {
    throw new Error(`Нет токена для ${username}; приглашения: ${Object.keys(scenario.tokensByUsername).join(', ')}`);
  }
  return token;
}

async function makeUser(request: APIRequestContext, role: 'own' | 'exp'): Promise<ScenarioUser> {
  const credentials = createCredentials(role);
  const created = await registerUser(request, credentials.username, credentials.password);
  const session = await loginUser(request, credentials.username, credentials.password);
  return { credentials, id: created.id, token: session.access_token };
}

export interface Accounts {
  readonly owner: ScenarioUser;
  readonly experts: readonly ScenarioUser[];
}

/**
 * Регистрирует только экспертов и отдаёт учётные данные владельца без
 * регистрации. Основной сценарий регистрирует владельца через интерфейс, чтобы
 * форма регистрации тоже была покрыта, — а пригласить можно только уже
 * существующего пользователя, поэтому экспертов готовим заранее.
 */
export async function prepareExperts(request: APIRequestContext): Promise<{
  readonly ownerCredentials: UserCredentials;
  readonly experts: readonly ScenarioUser[];
}> {
  const experts = await Promise.all(
    Array.from({ length: EXPERTS_REQUIRED }, () => makeUser(request, 'exp')),
  );
  return { ownerCredentials: createCredentials('own'), experts };
}

/**
 * Только аккаунты, без лобби. Нужно основному сценарию: лобби создаёт
 * владелец через интерфейс, а пригласить можно лишь существующего пользователя.
 */
export async function prepareAccounts(request: APIRequestContext): Promise<Accounts> {
  const owner = await makeUser(request, 'own');
  const experts = await Promise.all(
    Array.from({ length: EXPERTS_REQUIRED }, () => makeUser(request, 'exp')),
  );
  return { owner, experts };
}

export async function prepareScenario(request: APIRequestContext): Promise<Scenario> {
  const { owner, experts } = await prepareAccounts(request);

  const invitedUsernames = experts.map((expert) => expert.credentials.username);
  const lobby = await createLobby(request, owner.token, {
    title: uniqueLobbyTitle('Ранжирование'),
    description: 'E2E: конфиденциальное ранжирование',
    voting_type: 'ranking',
    alternatives: ALTERNATIVES,
    experts_required: EXPERTS_REQUIRED,
    invited_usernames: invitedUsernames,
  });

  // `username: null` у слота без адресата, и подставлять его в ключ нельзя —
  // таких слотов в сценарии нет (приглашаем по никам), но тип ответа это допускает,
  // и молчаливый пропуск здесь скрыл бы реальную ошибку сервера.
  const tokensByUsername: Record<string, string> = {};
  for (const invitation of lobby.invitations) {
    if (invitation.username === null) {
      throw new Error(
        `Лобби ${lobby.id}: в сценарии не ожидался слот без адресата (open_slot=${String(invitation.open_slot)})`,
      );
    }
    tokensByUsername[invitation.username] = invitation.invite_token;
  }

  const expectedTotals = rankTotals(RANK_VECTORS);
  const expectedBorda = bordaReference(expectedTotals, EXPERTS_REQUIRED, ALTERNATIVES.length);
  const expectedW = kendallWReference(expectedTotals, EXPERTS_REQUIRED, ALTERNATIVES.length);
  const expectedOrder = rankingReference(expectedTotals, expectedBorda).map((row) => {
    const name = ALTERNATIVES[row.index];
    if (name === undefined) throw new Error(`Нет альтернативы с индексом ${row.index}`);
    return name;
  });

  return {
    lobby,
    lobbyId: lobby.id,
    owner,
    experts,
    tokensByUsername,
    alternatives: ALTERNATIVES,
    expertsRequired: EXPERTS_REQUIRED,
    rankVectors: RANK_VECTORS,
    expectedTotals,
    expectedBorda,
    expectedW,
    expectedOrder,
  };
}
