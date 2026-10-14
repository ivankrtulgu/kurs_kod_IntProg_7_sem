/**
 * Куда попадает человек после входа в аккаунт.
 *
 * Жалоба: выход из аккаунта, попытка открыть лобби, вход — и вместо списка
 * лобби открывается `/lobbies/{id}/vote`. Список должен быть единственной
 * точкой входа после логина: с лобби у нового человека всё равно нет доступа,
 * пока он не принял приглашение.
 *
 * Проверяются три входа:
 *   1. Прямо на страницу лобби  → после входа список;
 *   2. Прямо на страницу ГОЛОСОВАНИЯ → после входа список;
 *   3. Обычный вход без всякого адреса → список.
 *
 * Запуск: `node e2e/login-landing-check.mjs` (нужен поднятый стенд).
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
const GUEST = `gl_${stamp}`;

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

try {
  for (const name of [OWNER, GUEST]) {
    await api('/auth/register', { method: 'POST', body: { username: name, password: PASSWORD } });
  }
  const owner = await api('/auth/login', { method: 'POST', body: { username: OWNER, password: PASSWORD } });
  const created = await api('/lobbies', {
    method: 'POST',
    token: owner.data.access_token,
    body: {
      title: 'Куда кидает после входа',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: [GUEST],
      open_links: 2,
    },
  });
  check(created.status === 201, 'лобби создано', `#${created.data?.id}`);
  const lobbyId = created.data.id;

  const context = await browser.newContext();
  const page = await context.newPage();

  /** Выйти, открыть `target`, войти через настоящую форму и вернуть адрес. */
  const landingAfterLogin = async (target) => {
    // Выходим НАСТОЯЩЕЙ кнопкой, а не очисткой localStorage: хранилище — только
    // проекция состояния zustand, и пока страница жива, `verify()` тут же
    // записывает токен обратно. Сброс localStorage «выхода» не делает, и сценарий
    // проверял бы не то, что заявлено.
    const logoutButton = page.getByRole('button', { name: /выйти/i });
    if ((await logoutButton.count()) > 0) {
      await logoutButton.click();
      await page.waitForURL(/\/login/, { timeout: 10000 }).catch(() => null);
    }
    await page.goto(`${BASE}${target}`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL(/\/login/, { timeout: 20000 }).catch(() => null);

    await page.locator('#login-username').fill(GUEST);
    await page.locator('#login-password').fill(PASSWORD);
    await page.getByRole('button', { name: /войти/i }).click();
    await page.waitForTimeout(2500);
    return page.url().replace(BASE, '');
  };

  const one = await landingAfterLogin(`/lobbies/${lobbyId}`);
  check(
    one === '/lobbies',
    'вход со страницы лобби ведёт в СПИСОК',
    one,
  );

  const two = await landingAfterLogin(`/lobbies/${lobbyId}/vote`);
  check(
    two === '/lobbies',
    'вход со страницы ГОЛОСОВАНИЯ ведёт в СПИСОК',
    two,
  );

  const three = await landingAfterLogin('');
  check(
    three === '/lobbies',
    'обычный вход ведёт в СПИСОК',
    three,
  );

  const body = await page.locator('body').innerText();
  check(/Мои лобби/.test(body), 'на экране действительно список лобби');

  await context.close();
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'ВХОД ВЕДЁТ В СПИСОК' : `ПРОВАЛЕНО ПРОВЕРОК: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);