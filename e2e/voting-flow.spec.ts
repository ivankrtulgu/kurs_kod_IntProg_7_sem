/**
 * Основной сквозной сценарий: один владелец создаёт лобби, три эксперта в
 * отдельных `BrowserContext` вводят ранжирование через интерфейс, владелец
 * видит завершение в реальном времени, итоги совпадают с независимо посчитанным
 * эталоном.
 *
 * Порядок проверок — от формы к математике: сначала убеждаемся, что путь
 * «создал → пригласил → вошёл → проголосовал» работает, потом сверяем цифры.
 */

import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';

import { getAudit, getLobby, getResults, listLobbies } from './support/api';
import { LOBBY_STATE_KEYS, VOTES_UPDATED_KEYS } from './support/contract';
import { isRecord, requireRecord } from './support/json';
import { bordaReference, kendallWReference, rankTotals, W_DECIMAL_PLACES } from './support/math';
import {
  ALTERNATIVES,
  EXPERTS_REQUIRED,
  orderForVector,
  prepareExperts,
  RANK_VECTORS,
} from './support/scenario';
import * as ui from './support/ui';

const NAV_TIMEOUT = 30_000;
const ACTION_TIMEOUT = 15_000;
const EXPECT_TIMEOUT = 20_000;

interface CapturedFrame {
  readonly url: string;
  readonly raw: string;
}

test('владелец создаёт лобби, три эксперта ранжируют, итоги сходятся с эталоном', async ({
  request,
  browser,
}) => {
  const { ownerCredentials, experts } = await prepareExperts(request);
  const invitedUsernames = experts.map((expert) => expert.credentials.username);

  const ownerContext = await browser.newContext({ baseURL: 'http://localhost' });
  const ownerPage = await ownerContext.newPage();

  // Слушаем канал до навигации: `LobbyPage` открывает WS сразу при монтировании,
  // и кадры с `votes_updated` иначе прошли бы мимо.
  const frames: CapturedFrame[] = [];
  ownerPage.on('websocket', (socket) => {
    socket.on('framereceived', (event) => {
      if (typeof event.payload === 'string') {
        frames.push({ url: socket.url(), raw: event.payload });
      }
    });
  });

  try {
    let lobbyId = 0;

    await test.step('владелец регистрируется через интерфейс', async () => {
      await ui.registerThroughUi(
        ownerPage,
        ownerCredentials.username,
        ownerCredentials.password,
        ACTION_TIMEOUT,
      );
      await expect(ownerPage).toHaveURL(/\/lobbies$/, { timeout: EXPECT_TIMEOUT });
    });

    await test.step('владелец создаёт лобби на 4 альтернативы и 3 экспертов', async () => {
      lobbyId = await ui.createLobbyThroughUi(
        ownerPage,
        {
          title: `Ранжирование ${ownerCredentials.username}`,
          description: 'E2E: конфиденциальное ранжирование',
          alternatives: ALTERNATIVES,
          expertsRequired: EXPERTS_REQUIRED,
          invitedUsernames,
        },
        ACTION_TIMEOUT,
      );
      expect(lobbyId).toBeGreaterThan(0);
      await expect(ownerPage.locator('.token')).toHaveCount(EXPERTS_REQUIRED, {
        timeout: EXPECT_TIMEOUT,
      });
    });

    const ownerToken = await readLocalStorageToken(ownerPage);
    const tokensFromUi = await ui.readInvitationTokens(ownerPage, ACTION_TIMEOUT);

    await test.step('токены из интерфейса совпадают с ответом API владельца', async () => {
      const detail = await getLobby(request, ownerToken, lobbyId);
      expect(detail.is_owner).toBe(true);
      expect(detail.voting_type).toBe('ranking');
      expect(detail.alternatives).toEqual([...ALTERNATIVES]);
      expect(detail.experts_required).toBe(EXPERTS_REQUIRED);
      expect(detail.invitations.map((item) => item.username)).toEqual(invitedUsernames);
      expect([...tokensFromUi]).toEqual(detail.invitations.map((item) => item.invite_token));
    });

    const tokensByUsername = new Map<string, string>();
    experts.forEach((expert, index) => {
      const token = tokensFromUi[index];
      if (token === undefined) throw new Error(`Нет токена для индекса ${index}`);
      tokensByUsername.set(expert.credentials.username, token);
    });

    const expertContexts: BrowserContext[] = [];
    try {
      for (const [position, expert] of experts.entries()) {
        await test.step(`эксперт ${position + 1} входит и активирует приглашение`, async () => {
          const context = await browser.newContext({ baseURL: 'http://localhost' });
          expertContexts.push(context);
          const page = await context.newPage();

          await ui.loginThroughUi(
            page,
            expert.credentials.username,
            expert.credentials.password,
            ACTION_TIMEOUT,
          );

          const token = tokensByUsername.get(expert.credentials.username);
          if (token === undefined) throw new Error('Токен не найден в сопоставлении');
          await ui.joinThroughUi(page, lobbyId, token, NAV_TIMEOUT);

          // Вход засчитан сервером: страница лобби доступна, а `has_voted` ещё false.
          const heading = page.getByRole('heading', { level: 1 });
          await expect(heading).toBeVisible({ timeout: EXPECT_TIMEOUT });
        });
      }

      await test.step('все три приглашения активированы в списке владельца', async () => {
        const detail = await getLobby(request, ownerToken, lobbyId);
        expect(detail.joined_count).toBe(EXPERTS_REQUIRED);
        expect(detail.invitations.every((item) => item.token_used)).toBe(true);
      });

      // Фаза A: каждый эксперт открывает страницу голосования, публикуя свой
      // открытый ключ. Ждать здесь строки ранжирования нельзя: контекст лобби, а
      // значит и форма оценки, выводится только когда ключи собраны ВСЕ. Поэтому
      // сначала все открывают страницу, и только потом все голосуют.
      for (const [position] of experts.entries()) {
        const context = expertContexts[position];
        if (context === undefined) throw new Error(`Нет контекста для эксперта ${position}`);
        const page = context.pages()[0];
        if (page === undefined) throw new Error('Страница эксперта потеряна');

        await test.step(`эксперт ${position + 1} публикует ключ слота`, async () => {
          await ui.enterVotingStage(page, lobbyId, NAV_TIMEOUT);
        });
      }

      // Фаза B: состав закрыт, соль KDF окончательна, форма оценки доступна.
      for (const [position] of experts.entries()) {
        const context = expertContexts[position];
        if (context === undefined) throw new Error(`Нет контекста для эксперта ${position}`);
        const page = context.pages()[0];
        if (page === undefined) throw new Error('Страница эксперта потеряна');

        await test.step(`эксперт ${position + 1} ранжирует и отправляет доли`, async () => {
          await ui.openVotingPage(page, lobbyId, NAV_TIMEOUT);

          const vector = RANK_VECTORS[position];
          if (vector === undefined) throw new Error(`Нет вектора рангов для эксперта ${position}`);
          await ui.applyRankOrder(page, orderForVector(vector, ALTERNATIVES), ACTION_TIMEOUT);
          await ui.submitVoteThroughUi(page, EXPECT_TIMEOUT);
        });
      }

      await test.step('своя сумма столбца опубликована, а своя оценка — нет', async () => {
        for (const context of expertContexts) {
          const page = context.pages()[0];
          if (page === undefined) throw new Error('Страница эксперта потеряна');
          // Заголовок фазы 2 («Сумма столбца опубликована», PhaseTwoPanel.tsx:54) —
          // это подтверждение, что слот опубликовал A_k. Раньше здесь искался
          // «Доли приняты»: такого текста в приложении нет, это был остаток прежней
          // версии интерфейса, и проверка падала бы не по существу, а по несуществующей строке.
          await expect(page.getByRole('heading', { name: 'Сумма столбца опубликована' })).toBeVisible({
            timeout: EXPECT_TIMEOUT,
          });
        }
      });

      const expectedTotals = rankTotals(RANK_VECTORS);
      const expectedBorda = bordaReference(expectedTotals, EXPERTS_REQUIRED, ALTERNATIVES.length);
      const expectedW = kendallWReference(expectedTotals, EXPERTS_REQUIRED, ALTERNATIVES.length);

      await test.step('канал владельца прислал завершение без данных оценок', async () => {
        const parsed = frames.map((frame) => parseFrame(frame.raw));
        const completed = parsed.filter(
          (event) => event.type === 'votes_updated' && event.completed === true,
        );
        expect(completed.length).toBeGreaterThanOrEqual(1);

        for (const event of parsed) {
          assertFrameShape(event);
        }
        // Ни один кадр не содержит имён экспертов или их рангов.
        for (const frame of frames) {
          for (const expert of experts) {
            expect(frame.raw).not.toContain(expert.credentials.username);
          }
          expect(frame.raw).not.toContain('shares');
          expect(frame.raw).not.toContain('ranks');
        }
      });

      await test.step('API отдаёт суммы, Борда и W, совпадающие с эталоном', async () => {
        const results = await getResults(request, ownerToken, lobbyId);
        expect(results.voting_type).toBe('ranking');
        expect(results.direction).toBe('lower_better');
        expect(results.participant_count).toBe(EXPERTS_REQUIRED);
        expect(results.tie_correction_sum).toBe(0);
        expect([...results.methods]).toEqual(['sum', 'borda', 'kendall_w']);

        // Эталон §8.1: R_j = Σ_i r_ij, где r_ij — ранг альтернативы j.
        //
        // ВНИМАНИЕ: этот шаг фиксирует найденный дефект приложения, а не ошибку
        // теста. `RankingInput.tsx:30` строит черновик как
        // `values: order.map((_, position) => position + 1)` — то есть по ИНДЕКСУ
        // ПОЗИЦИИ в списке, тогда как контракт payload'а (`splitSecret.ts:158`)
        // требует `values[alternativeIndex]`. Поэтому перестановка строк
        // экспертом не доходит до сервера: сервер получает [1,2,3,4] по порядку
        // объявления альтернатив для КАЖДОГО эксперта и считает итоги по этому
        // вектору, а не по введённой оценке. Симптом: вместо ожидаемых
        // [4,5,10,11] приходят [3,6,9,12] = 3·[1,2,3,4].
        //
        // Исправление (одна строка в RankingInput.tsx):
        //   const values = new Array<number>(order.length).fill(0);
        //   order.forEach((row, position) => { values[row.index] = position + 1; });
        //   return { values, complete: order.length === alternatives.length };
        //
        // Остальные три типа ввода корректны: ScoresInput, SingleChoiceInput и
        // RankingWithTiesInput индексируют значения по номеру альтернативы.
        expect(readIndexMap(results.totals)).toEqual([...expectedTotals]);
        expect(readIndexMap(results.borda_scores)).toEqual([...expectedBorda]);
        expect(results.concordance_w).toBeCloseTo(expectedW ?? 0, W_DECIMAL_PLACES);
        expect(results.ranking.map((row) => row.name)).toEqual([...ALTERNATIVES]);
        expect(results.ranking.map((row) => row.position)).toEqual([1, 2, 3, 4]);
      });

      await test.step('интерфейс итогов показывает тот же порядок', async () => {
        await ui.openResultsPage(ownerPage, lobbyId, NAV_TIMEOUT);
        const order = await ui.readResultTableOrder(ownerPage, ACTION_TIMEOUT);
        expect(order).toEqual([...ALTERNATIVES]);
        await expect(ownerPage.getByText('высокая согласованность')).toBeVisible({
          timeout: EXPECT_TIMEOUT,
        });
      });

      await test.step('владелец видит аудит, эксперт — нет', async () => {
        const audit = await getAudit(request, ownerToken, lobbyId);
        const counts = new Map<string, number>();
        for (const entry of audit) {
          counts.set(entry.action, (counts.get(entry.action) ?? 0) + 1);
        }
        expect(counts.get('create_lobby') ?? 0).toBe(1);
        expect(counts.get('join') ?? 0).toBe(EXPERTS_REQUIRED);
        expect(counts.get('submit_shares') ?? 0).toBe(EXPERTS_REQUIRED);
        // Аудит лобби не содержит входов в систему: этот журнал — про лобби.
        expect(audit.some((entry) => entry.action === 'login')).toBe(false);

        const expertToken = await readLocalStorageToken(
          expertContexts[0]?.pages()[0] ?? ownerPage,
        );
        await expect(getAudit(request, expertToken, lobbyId)).rejects.toThrow();
      });

      await test.step('список лобби содержит сессию у каждого участника', async () => {
        const ownerList = await listLobbies(request, ownerToken);
        expect(ownerList.some((item) => item.id === lobbyId)).toBe(true);
        for (const expert of experts) {
          const page = expertContexts[experts.indexOf(expert)]?.pages()[0];
          if (page === undefined) throw new Error('Страница эксперта потеряна');
          const token = await readLocalStorageToken(page);
          const list = await listLobbies(request, token);
          const found = list.find((item) => item.id === lobbyId);
          expect(found?.has_voted).toBe(true);
        }
      });
    } finally {
      for (const context of expertContexts) await context.close();
    }
  } finally {
    await ownerContext.close();
  }
});

interface ParsedFrame {
  readonly type: string;
  readonly keys: readonly string[];
  readonly completed?: boolean;
}

function parseFrame(raw: string): ParsedFrame {
  const parsed: unknown = JSON.parse(raw);
  const record = requireRecord(parsed, 'ws-frame');
  const type = record['type'];
  if (typeof type !== 'string') throw new Error(`WS-кадр без type: ${raw}`);
  return {
    type,
    keys: Object.keys(record).sort(),
    ...(typeof record['completed'] === 'boolean' ? { completed: record['completed'] } : {}),
  };
}

function expectedFrameKeys(type: string): readonly string[] | null {
  if (type === 'lobby_state') return [...LOBBY_STATE_KEYS].sort();
  if (type === 'votes_updated') return [...VOTES_UPDATED_KEYS].sort();
  if (type === 'error') return ['message', 'type'];
  return null;
}

/** WS-кадр обязан совпадать с контрактом §5.5 по набору ключей — иначе это утечка. */
function assertFrameShape(frame: ParsedFrame): void {
  const expected = expectedFrameKeys(frame.type);
  if (expected === null) {
    throw new Error(`Неизвестный тип WS-кадра: ${frame.type}`);
  }
  const actual = [...frame.keys].sort();
  const missing = expected.filter((key) => !actual.includes(key));
  const extra = actual.filter((key) => !expected.includes(key));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `WS-кадр ${frame.type}: лишние ключи [${extra.join(', ')}], ` +
        `отсутствуют [${missing.join(', ')}]`,
    );
  }
}

async function readLocalStorageToken(page: Page): Promise<string> {
  const value = await page.evaluate(() => window.localStorage.getItem('smpc.auth'));
  if (value === null) throw new Error('В localStorage нет ключа smpc.auth');
  const parsed: unknown = JSON.parse(value);
  if (!isRecord(parsed)) throw new Error('smpc.auth не объект');
  const state = parsed['state'];
  if (!isRecord(state)) throw new Error('smpc.auth.state отсутствует');
  const token = state['token'];
  if (typeof token !== 'string' || token === '') throw new Error('Токен пуст');
  return token;
}

/** `totals` приходят с ключами-индексами («0»…«n−1»), приводим к массиву. */
function readIndexMap(source: Readonly<Record<string, number>> | null): number[] {
  if (source === null) throw new Error('Ожидался непустой объект с ключами-индексами');
  const keys = Object.keys(source).sort((left, right) => Number(left) - Number(right));
  return keys.map((key) => {
    const value = source[key];
    if (value === undefined) throw new Error(`Нет значения для ключа ${key}`);
    return value;
  });
}
