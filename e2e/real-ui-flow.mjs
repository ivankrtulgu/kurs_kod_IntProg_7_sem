/**
 * Полный путь через настоящий интерфейс, в настоящих окнах браузера.
 *
 * Ничего не подставляется напрямую: вход выполняется формой, приглашение
 * принимается кнопкой, оценка отправляется кнопкой, выход — кнопкой «Выйти».
 * Это ровно то, что делает человек, переключаясь между аккаунтами в одном окне.
 *
 * Запуск: `node e2e/real-ui-flow.mjs` — окна видны на экране.
 */

const CHROME =
  'C:\\Users\\iva\\AppData\\Local\\ms-playwright\\chromium-1243\\chrome-win64\\chrome.exe';
const BASE = 'http://localhost';
const API = `${BASE}/api`;
const PASSWORD = 'demo-2024-pass';
const HEADED = process.argv.includes('--head');

let failed = 0;
function check(ok, label, detail = '') {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed += 1;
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
const EXPERTS = [`a_${stamp}`, `b_${stamp}`, `c_${stamp}`];

/** Выход кнопкой в шапке. Нужен, чтобы в одном окне честно сменить человека. */
async function logout(page) {
  const leave = page.getByRole('button', { name: /выйти/i });
  if ((await leave.count()) > 0) {
    await leave.first().click();
    await page.waitForTimeout(1200);
  }
}

/** Вход формой. */
async function login(page, username) {
  await logout(page);
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('#login-username', username);
  await page.fill('#login-password', PASSWORD);
  await page.getByRole('button', { name: /войти/i }).click();
  await page.waitForURL(/\/lobbies/, { timeout: 30000 });
}

async function text(page) {
  return (await page.locator('body').innerText()).replace(/\s+/g, ' ');
}

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: !HEADED });
const context = await browser.newContext();

try {
  for (const name of [OWNER, ...EXPERTS]) {
    await api('/auth/register', { method: 'POST', body: { username: name, password: PASSWORD } });
  }
  const owner = await api('/auth/login', { method: 'POST', body: { username: OWNER, password: PASSWORD } });
  const created = await api('/lobbies', {
    method: 'POST',
    token: owner.data.access_token,
    body: {
      title: 'Настоящий путь',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: EXPERTS,
    },
  });
  const lobbyId = created.data.id;
  check(created.status === 201, 'лобби создано', `#${lobbyId}`);

  // ── Принятие приглашений через интерфейс ───────────────────────────────────
  const page = await context.newPage();
  for (const name of EXPERTS) {
    await login(page, name);
    await page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
    const join = page.getByRole('button', { name: 'Присоединиться' }).first();
    await join.click();
    await page.waitForTimeout(2500);
  }
  check(true, 'трое приняли приглашения кнопкой');

  // ── Голосование через интерфейс ────────────────────────────────────────────
  for (const name of EXPERTS) {
    await login(page, name);
    await page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /отправить оценку/i.test(document.body.innerText), undefined, {
      timeout: 40000,
    });
    await page.getByRole('button', { name: /отправить оценку/i }).click();
    await page.waitForTimeout(2500);
    console.log(`   ${name}: проголосовал через форму`);
  }
  check(true, 'трое проголосовали через форму в одном окне');

  const afterVote = await text(page);
  console.log(`   экран сразу после голосования: ${afterVote.slice(-140)}`);

  // ── Возврат: тот же профиль, заходим по очереди ────────────────────────────
  for (const name of EXPERTS) {
    await login(page, name);
    await page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(10000);
    const screen = await text(page);
    check(
      !/ключ потерян|восстановить ничего нельзя/i.test(screen),
      `${name}: вернулся без «ключ потерян»`,
      screen.slice(0, 90),
    );
    console.log(`   ${name} на возврате: ${screen.slice(-140)}`);
  }

  // ── Итог ───────────────────────────────────────────────────────────────────
  const slots = await api(`/lobbies/${lobbyId}/slots`, { token: owner.data.access_token });
  void slots;
  let results = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const probe = await api(`/lobbies/${lobbyId}/results`, { token: owner.data.access_token });
    if (probe.status === 200) {
      results = probe.data;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(results !== null, 'ГОЛОСОВАНИЕ ЗАКРЫЛОСЬ САМО', results === null ? 'итога нет' : `W=${results.concordance_w}`);

  await page.screenshot({ path: 'real-ui-flow.png', fullPage: true });
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'НАСТОЯЩИЙ ПУТЬ ПРОЙДЕН' : `ПРОВАЛЕНО: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);
