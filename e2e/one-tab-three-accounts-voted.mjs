/**
 * Сценарий-регрессия: «одна вкладка, три аккаунта проголосовали ДО закрытия
 * состава; последний дожимает всех».
 *
 * Это ровно тот баг, ради которого появился мульти-аккаунтный дозавершитель.
 * Последовательность, которая раньше застревала на «1 / 3»:
 *
 *   1. e1 входит, открывает голосование и жмёт «Сохранить оценку» (состав ещё не
 *      закрыт — ключей 1 из 3), вкладку закрывает;
 *   2. e2 делает то же (ключей 2 из 3);
 *   3. e3 входит и открывает голосование — его ключ ЗАКРЫВАЕТ состав, кнопка уже
 *      «Отправить оценку». e3 голосует (это первая отправка, «1 / 3»);
 *   4. БЕЗ повторного входа и БЕЗ действия человека фон обязан дожать черновики
 *      e1 и e2 по их токенам из `store/accountVault`.
 *
 * Итог: состав отправок доходит до 3, и лобби закрывается само. Раньше это
 * требовало зайти под каждым аккаунтом заново.
 *
 * Запуск: `node e2e/one-tab-three-accounts-voted.mjs` (нужен поднятый стенд).
 */

const CHROME =
  'C:\\Users\\iva\\AppData\\Local\\ms-playwright\\chromium-1243\\chrome-win64\\chrome.exe';
const BASE = 'http://localhost';
const API = `${BASE}/api`;
const PASSWORD = 'demo-2024-pass';

let failed = 0;
function check(ok, label, detail = '') {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed += 1;
  return ok;
}

async function api(path, { method = 'GET', body, token } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}

const stamp = Date.now().toString().slice(-8);
const OWNER = `own_${stamp}`;
const EXPERTS = [`e1_${stamp}`, `e2_${stamp}`, `e3_${stamp}`];
const VOTE_URL = (id) => `${BASE}/lobbies/${id}/vote`;

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

/**
 * Войти как `username` в общем контексте: открыть новую вкладку с токеном аккаунта
 * в localStorage.
 *
 * `addInitScript` дописывается к контексту, поэтому каждый следующий вход
 * перекрывает предыдущий ДЛЯ НОВЫХ вкладок — а старые уже закрыты. Токен
 * подхватывается стором аутентификации на загрузке, и на инициализации модуля
 * `auth` тот же токен попадает в `store/accountVault` — без этого фон не смог бы
 * отправить за аккаунт, который сейчас не активен.
 */
async function enterAs(context, username) {
  const { data } = await api('/auth/login', {
    method: 'POST',
    body: { username, password: PASSWORD },
  });
  await context.addInitScript(
    ([token, user]) => {
      window.localStorage.setItem(
        'smpc.auth',
        JSON.stringify({ state: { token, user }, version: 0 }),
      );
    },
    [data.access_token, data.user],
  );
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log(`   [ошибка ${username}] ${String(e).slice(0, 140)}`));
  await page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
  return { page, token: data.access_token };
}

async function waitForButton(page, pattern, timeout = 45000) {
  await page.waitForFunction(
    () => /сохранить оценку|отправить оценку/i.test(document.body.innerText),
    undefined,
    { timeout },
  );
  await page.getByRole('button', { name: pattern }).click();
}

/**
 * Принять приглашение через интерфейс: именно там создаётся и публикуется ключ
 * слота. Без этого слот остаётся пустым, состав не собирается, и страница
 * голосования висит на ожидании.
 */
async function acceptInvite(page) {
  await page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Присоединиться' }).first().click();
  await page.waitForTimeout(2500);
}

try {
  for (const name of [OWNER, ...EXPERTS]) {
    await api('/auth/register', { method: 'POST', body: { username: name, password: PASSWORD } });
  }
  const owner = await api('/auth/login', {
    method: 'POST',
    body: { username: OWNER, password: PASSWORD },
  });
  const created = await api('/lobbies', {
    method: 'POST',
    token: owner.data.access_token,
    body: {
      title: 'Три аккаунта проголосовали раньше',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: EXPERTS,
    },
  });
  check(created.status === 201, 'лобби создано', `#${created.data?.id}`);
  const lobbyId = created.data.id;

  // Общий контекст = один профиль браузера: общие localStorage и IndexedDB.
  const context = await browser.newContext();

  // ── e1 и e2 принимают и голосуют, пока состав НЕ закрыт ────────────────────
  for (const name of [EXPERTS[0], EXPERTS[1]]) {
    const { page } = await enterAs(context, name);
    await acceptInvite(page);
    await page.goto(VOTE_URL(lobbyId), { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => /сохранить оценку|отправить оценку/i.test(document.body.innerText),
      undefined,
      { timeout: 45000 },
    );
    const bodyText = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    check(
      /сохранить оценку/i.test(bodyText),
      `${name}: форма предлагает СОХРАНИТЬ (состав ещё не закрыт)`,
      bodyText.slice(0, 90),
    );
    await waitForButton(page, /сохранить оценку/i);
    await page.waitForFunction(() => /оценка сохранена/i.test(document.body.innerText), undefined, {
      timeout: 20000,
    });
    await page.close();
    console.log(`   ${name}: черновик сохранён, вкладка закрыта`);
  }

  // ── e3 принимает: его ключ закрывает состав, он отправляет первым ──────────
  const { page: page3 } = await enterAs(context, EXPERTS[2]);
  await acceptInvite(page3);
  await page3.goto(VOTE_URL(lobbyId), { waitUntil: 'domcontentloaded' });
  await page3.waitForFunction(
    () => /отправить оценку/i.test(document.body.innerText),
    undefined,
    { timeout: 45000 },
  );
  await waitForButton(page3, /отправить оценку/i);
  await page3.waitForTimeout(4000);
  console.log('   e3: проголосовал (первая отправка)');

  // ── Фон обязан дожать e1 и e2 САМ, без повторного входа ────────────────────
  let submitted = 0;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const detail = await api(`/lobbies/${lobbyId}`, { token: owner.data.access_token });
    submitted = detail.data?.submitted_count ?? 0;
    if (submitted >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(
    submitted === 3,
    'фон дожал e1 и e2 без повторного входа (3 / 3)',
    `отправок: ${submitted}`,
  );

  let results = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const probe = await api(`/lobbies/${lobbyId}/results`, { token: owner.data.access_token });
    if (probe.status === 200) {
      results = probe.data;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(
    results !== null,
    'ГОЛОСОВАНИЕ ЗАКРЫЛОСЬ САМО',
    results === null ? 'итога нет' : `W=${results.concordance_w}, мест=${results.ranking.length}`,
  );

  await page3.close();
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'ТРИ АККАУНТА ЗАРАНЕЕ — ПРОЙДЕНО' : `ПРОВАЛЕНО ПРОВЕРОК: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);
