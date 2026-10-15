/**
 * Проверки приватности SMPC (docs/architecture.md §3.1.4, §5.4).
 *
 * Утверждения здесь отрицательные, и в этом весь смысл: сервер не отдаёт ничьи
 * индивидуальные оценки, ни токены чужих приглашений, ни чужие логины, а аудит
 * закрыт от эксперта. Положительные числа (итоги, W) — только контрольная рамка:
 * без них отрицание ничего не доказывает, потому что пустой ответ не утекает.
 *
 * ## Почему голосование идёт через интерфейс, а не через API
 *
 * Сервер принимает только замаскированные строки (`{values, t_value}`) с
 * `extra="forbid"` и отвергает открытые векторы. Маски считает браузер: попарное
 * аддитивное маскирование поверх ECDH→HKDF (uint31 на пару слотов). Повторить
 * это в тесте — значило бы продублировать криптографию и проверять её копию, а не
 * приложение; отправить открытые векторы сервер просто отвергнет.
 *
 * Поэтому setup (аккаунты, лобби, приглашения) остался на API — там клиентской
 * криптографии нет, — а голосование выполняется в настоящем UI, по одному
 * браузерному контексту на эксперта.
 *
 * ## Статус проверки
 *
 * Спека прогоняется как обычный `@playwright/test`-тест и зелёная на живом
 * docker-стеке: `npx playwright test` в каталоге `e2e` (один воркер). Setup —
 * на API, голосование — в реальном UI, по одному браузерному контексту на
 * эксперта. Тот же сценарий дублирует standalone-скрипт
 * `e2e/manual-browser-check.mjs`; держать их стоит синхронно, но зелёный прогон
 * здесь относится именно к этой спеке. См. `docs/manual-test.md` §6.
 */

import { expect, test, type BrowserContext, type Page } from '@playwright/test';

import {
  call,
  getAuditRaw,
  getLobby,
  getLobbyRaw,
  getResults,
  getResultsRaw,
  loginUser,
  registerUser,
} from './support/api';
import { RESULTS_KEYS } from './support/contract';
import { collectStrings, expectExactKeys, isRecord, requireRecord } from './support/json';
import { orderForVector } from './support/scenario';
import { W_DECIMAL_PLACES } from './support/math';
import * as ui from './support/ui';

const NAV_TIMEOUT = 30_000;
const ACTION_TIMEOUT = 15_000;
const EXPECT_TIMEOUT = 30_000;

/** Посторонний пользователь, которому лобби не принадлежит и в котором он не участвует. */
async function strangerToken(
  request: Parameters<typeof registerUser>[0],
  unique: string,
): Promise<string> {
  const username = `stranger_${unique}`;
  await registerUser(request, username, 'stranger-password-42');
  const session = await loginUser(request, username, 'stranger-password-42');
  return session.access_token;
}

test('индивидуальные оценки не утекают ни через результаты, ни через детали лобби', async ({
  request,
  browser,
}) => {
  const unique = String(Date.now());
  const { prepareScenario } = await import('./support/scenario');
  const scenario = await prepareScenario(request);
  const { lobbyId, owner, experts, tokensByUsername, alternatives, expertsRequired } = scenario;

  const contexts: BrowserContext[] = [];
  try {
    // ── фаза A: вход, активация приглашения, публикация ключа слота ──────────
    const pages: Page[] = [];
    for (const [position, expert] of experts.entries()) {
      const context = await browser.newContext();
      contexts.push(context);
      const page = await context.newPage();
      pages.push(page);

      await ui.loginThroughUi(
        page,
        expert.credentials.username,
        expert.credentials.password,
        ACTION_TIMEOUT,
      );
      const token = tokensByUsername[expert.credentials.username];
      if (token === undefined) {
        throw new Error(`Нет приглашения для ${expert.credentials.username}`);
      }
      await ui.joinThroughUi(page, lobbyId, token, NAV_TIMEOUT);
      // Ключ публикуется эффектом usePeers при монтировании /vote, но отправить
      // строку можно лишь когда ключи собраны все. Поэтому страницу открывают все
      // сразу, и лишь потом все голосуют — иначе попарные маски не с чем посчитать.
      await ui.enterVotingStage(page, lobbyId, NAV_TIMEOUT);
      void position;
    }

    // ── фаза B: оценка и отправка замаскированной строки ────────────────────
    for (const [position, expert] of experts.entries()) {
      const page = pages[position];
      if (page === undefined) throw new Error('Страница эксперта потеряна');
      const vector = scenario.rankVectors[position];
      if (vector === undefined) throw new Error('Нет вектора рангов');
      await ui.awaitVotingReady(page, NAV_TIMEOUT);
      await ui.applyRankOrder(page, orderForVector(vector, alternatives), ACTION_TIMEOUT);
      await ui.submitVoteThroughUi(page, EXPECT_TIMEOUT);
      void expert;
    }

    // ── отрицательные утверждения ───────────────────────────────────────────
    await test.step('после кворума лобби завершено', async () => {
      const detail = await getLobby(request, owner.token, lobbyId);
      expect(detail.status).toBe('completed');
      expect(detail.submitted_count).toBe(expertsRequired);
    });

    await test.step('итоги не содержат ни логинов, ни паролей, ни индивидуальных рангов', async () => {
      const raw = await getResultsRaw(request, owner.token, lobbyId);
      expect(raw.status).toBe(200);
      const text = JSON.stringify(raw.body);
      for (const expert of experts) {
        expect(text).not.toContain(expert.credentials.username);
        expect(text).not.toContain(expert.credentials.password);
      }
      // Ни один вектор рангов отдельного эксперта не встречается в ответе целиком.
      for (const vector of scenario.rankVectors) {
        expect(text).not.toContain(JSON.stringify(vector));
      }
      // Сервер не имеет и не должен иметь этих полей в ответе с итогами.
      expect(text).not.toContain('invite_token');
      expect(text).not.toContain('user_id');
      expect(text).not.toContain('shares');
    });

    await test.step('тело итогов содержит ровно контрактные ключи', async () => {
      const raw = await getResultsRaw(request, owner.token, lobbyId);
        expectExactKeys(requireRecord(raw.body, 'GET /results'), RESULTS_KEYS, 'GET /results');
    });

    await test.step('в итогах нет посторонних строк', async () => {
      const raw = await getResultsRaw(request, owner.token, lobbyId);
      const allowed = new Set<string>([
        ...alternatives,
        'sum',
        'borda',
        'kendall_w',
        'ranking',
        'scores',
        'single_choice',
        'ranking_with_ties',
        'lower_better',
        'higher_better',
        'completed',
        'active',
      ]);
      for (const value of collectStrings(raw.body)) {
        if (allowed.has(value)) continue;
        // Метки и даты — единственное, что не является ни именем альтернативы,
        // ни именем метода; остальное в ответе быть не должно.
        if (/^\d{4}-\d{2}-\d{2}T/.test(value)) continue;
        throw new Error(`В итогах встретилась посторонняя строка: ${value}`);
      }
    });

    await test.step('суммы равны сумме рангов, заявленных экспертами', async () => {
      const results = await getResults(request, owner.token, lobbyId);
      const totals = Object.keys(results.totals)
        .sort((left, right) => Number(left) - Number(right))
        .map((key) => results.totals[key]);
      expect(totals).toEqual([...scenario.expectedTotals]);
      expect(results.concordance_w).toBeCloseTo(scenario.expectedW ?? 0, W_DECIMAL_PLACES);
    });

    await test.step('эксперт не видит токены приглашений', async () => {
      const expert = experts[0];
      if (expert === undefined) throw new Error('Нет эксперта');
      const detail = await getLobby(request, expert.token, lobbyId);
      expect(detail.invitations).toEqual([]);
      expect(detail.is_owner).toBe(false);
      // `invite_token` — часть контракта, поэтому голая подстрока 'invite_token'
      // матчит имя поля, а не секрет. Правильная проверка: своё приглашение
      // погашено входом (поле пусто), а значения токенов наружу не выходят.
      expect(detail.invite_token).toBeNull();
      const raw = await getLobbyRaw(request, expert.token, lobbyId);
      const text = JSON.stringify(raw.body);
      for (const inviteToken of Object.values(tokensByUsername)) {
        expect(text).not.toContain(inviteToken);
      }
    });

    await test.step('аудит недоступен эксперту и не содержит паролей', async () => {
      const expert = experts[0];
      if (expert === undefined) throw new Error('Нет эксперта');
      const forbidden = await getAuditRaw(request, expert.token, lobbyId);
      expect(forbidden.status).toBe(403);

      const raw = await getAuditRaw(request, owner.token, lobbyId);
      expect(raw.status).toBe(200);
      const items = raw.body;
      if (!Array.isArray(items)) throw new Error('Аудит не вернул массив записей');
      const text = JSON.stringify(items);
      for (const expert of experts) {
        expect(text).not.toContain(expert.credentials.password);
      }
      const actions = items.map((item) =>
        isRecord(item) ? String(item['action']) : '<не объект>',
      );
      expect(actions.filter((action) => action === 'submit_shares')).toHaveLength(expertsRequired);
    });

    await test.step('посторонний не видит ни лобби, ни итогов', async () => {
      const stranger = await strangerToken(request, unique);
      const detail = await call(request, 'GET', `/lobbies/${lobbyId}`, { token: stranger });
      expect([403, 404]).toContain(detail.status);
      const results = await call(request, 'GET', `/lobbies/${lobbyId}/results`, {
        token: stranger,
      });
      expect([403, 404]).toContain(results.status);
    });
  } finally {
    for (const context of contexts) {
      await context.close();
    }
  }
});
