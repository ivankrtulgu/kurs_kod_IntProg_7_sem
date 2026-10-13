/**
 * Приглашение живёт в списке, а не на странице лобби.
 *
 * Проверяет ровно то, на что жаловались:
 *
 *   1. Эксперту, открывшему ссылку `/lobbies/{id}` БЕЗ принятия приглашения,
 *      не показывают страницу лобби с приглашением — его отправляют в список.
 *   2. При этом приглашение НЕ теряется: оно лежит в списке отдельной карточкой
 *      с кнопками «Присоединиться» и «Отказаться».
 *   3. «Присоединиться» открывает страницу голосования.
 *   4. «Отказаться» убирает приглашение из списка.
 *   5. После принятия лобби переезжает в «Участвую».
 *
 * Запуск: `node e2e/invite-in-list-check.mjs` (нужен поднятый стенд).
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

async function openAs(browser, username) {
  const { data } = await api('/auth/login', {
    method: 'POST',
    body: { username, password: PASSWORD },
  });
  const context = await browser.newContext();
  await context.addInitScript(
    ([token, user]) => {
      window.localStorage.setItem('smpc.auth', JSON.stringify({ state: { token, user }, version: 0 }));
    },
    [data.access_token, data.user],
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => console.log(`   [ошибка страницы ${username}] ${String(error).slice(0, 140)}`));
  return { context, page, token: data.access_token, username };
}

const stamp = Date.now().toString().slice(-8);
const OWNER = `own_${stamp}`;
const BOB = `ib_${stamp}`;

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

try {
  for (const name of [OWNER, BOB]) {
    await api('/auth/register', { method: 'POST', body: { username: name, password: PASSWORD } });
  }
  const owner = await openAs(browser, OWNER);

  const created = await api('/lobbies', {
    method: 'POST',
    token: owner.token,
    body: {
      title: 'Приглашение в списке',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: [BOB],
      open_links: 2,
    },
  });
  check(created.status === 201, 'лобби создано', `#${created.data?.id}`);
  const lobbyId = created.data.id;

  const bob = await openAs(browser, BOB);

  // ── 1. Прямой заход на страницу лобби без принятия ─────────────────────────
  await bob.page.goto(`${BASE}/lobbies/${lobbyId}`, { waitUntil: 'domcontentloaded' });
  await bob.page.waitForTimeout(2000);
  check(
    bob.page.url().endsWith('/lobbies'),
    'заход на /lobbies/{id} уводит в СПИСОК, а не на страницу лобби',
    bob.page.url().replace(BASE, ''),
  );
  const strayText = await bob.page.locator('body').innerText();
  check(
    !/Вас пригласили в это голосование/.test(strayText),
    'панель приглашения на странице лобби больше не показывается',
  );

  // ── 2. Приглашение лежит в списке ──────────────────────────────────────────
  check(
    /Приглашения/.test(strayText),
    'в списке есть раздел «Приглашения»',
  );
  check(
    /Присоединиться/.test(strayText) && /Отказаться/.test(strayText),
    'в карточке приглашения обе кнопки',
  );

  // ── 3. Присоединиться ведёт на голосование ────────────────────────────────
  await bob.page.getByRole('button', { name: 'Присоединиться' }).click();
  await bob.page.waitForTimeout(2500);
  check(
    bob.page.url().includes(`/lobbies/${lobbyId}/vote`),
    '«Присоединиться» открывает страницу голосования',
    bob.page.url().replace(BASE, ''),
  );

  // ── 4. После принятия — раздел «Участвую» ─────────────────────────────────
  await bob.page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
  await bob.page.waitForTimeout(1500);
  const afterJoin = await bob.page.locator('body').innerText();
  check(/Участвую/.test(afterJoin), 'после принятия лобби в разделе «Участвую»');

  // ── 5. Отказ убирает приглашение ───────────────────────────────────────────
  // Второе лобби — чтобы проверить именно отказ, а не уже принятое приглашение.
  const second = await api('/lobbies', {
    method: 'POST',
    token: owner.token,
    body: {
      title: 'Отказ от приглашения',
      voting_type: 'ranking',
      alternatives: ['X', 'Y', 'Z'],
      experts_required: 3,
      invited_usernames: [BOB],
      open_links: 2,
    },
  });
  await bob.page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
  await bob.page.waitForTimeout(1500);
  const cards = bob.page.locator('.lobby-card');
  const count = await cards.count();
  check(count >= 2, 'в списке видны оба приглашения', `карточек: ${count}`);
  // Отказаться от последней карточки — той, что со словом «Отказ».
  const refuse = bob.page.getByRole('button', { name: 'Отказаться' }).last();
  await refuse.click();
  await bob.page.waitForTimeout(2000);
  const afterDecline = await bob.page.locator('body').innerText();
  check(
    !/Отказ от приглашения/.test(afterDecline),
    'после «Отказаться» приглашение исчезло из списка',
    `лобби #${second.data?.id}`,
  );

  await bob.context.close();
  await owner.context.close();
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'ПРИГЛАШЕНИЯ В СПИСКЕ' : `ПРОВАЛЕНО ПРОВЕРОК: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);