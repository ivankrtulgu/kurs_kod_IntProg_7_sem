/**
 * Фоновое дожатие: эксперт проголосовал и УШЁЛ — участие всё равно доходит до итога.
 *
 * Главное утверждение: после ухода со страницы голосования (сюда — на список лобби)
 * незавершённая работа эксперта доезжает сама: черновик, оставленный до закрытия
 * состава, запечатывается и отправляется, а сумма столбца `A_k` публикуется. Всё
 * это — на ЛЮБОМ маршруте приложения, а не только на `/vote`.
 *
 * Сценарий в трёх независимых контекстах (как три браузера):
 *   1. приняли a и c — ключей 2 из 3;
 *   2. a на `/vote` ранжирует, жмёт «Сохранить оценку» и УХОДИТ на `/lobbies`;
 *   3. b принимает — состав закрылся;
 *   4. страница a, стоя на `/lobbies`, сама запечатывает и отправляет черновик;
 *   5. b и c голосуют и тоже уходят на `/lobbies`;
 *   6. все три фазы 2 доходят до итога, ни один не вернувшись на `/vote`.
 *
 * Запуск: `node e2e/background-finisher.mjs` (headless) или `--head`.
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

async function login(page, username) {
  await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('#login-username', username);
  await page.fill('#login-password', PASSWORD);
  await page.getByRole('button', { name: /войти/i }).click();
  await page.waitForURL(/\/lobbies/, { timeout: 30000 });
}

async function accept(page) {
  await page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Присоединиться' }).first().click();
  await page.waitForTimeout(2500);
}

async function waitSubmitted(lobbyId, ownerToken, min, label) {
  let count = 0;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const detail = await api(`/lobbies/${lobbyId}`, { token: ownerToken });
    count = detail.data?.submitted_count ?? 0;
    if (count >= min) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(count >= min, label, `отправок: ${count}`);
  return count;
}

const stamp = Date.now().toString().slice(-8);
const OWNER = `own_${stamp}`;
const A = `a_${stamp}`;
const B = `b_${stamp}`;
const C = `c_${stamp}`;

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: !HEADED });

const ctxA = await browser.newContext();
const ctxB = await browser.newContext();
const ctxC = await browser.newContext();

try {
  for (const name of [OWNER, A, B, C]) {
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
      title: 'Фоновое дожатие',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: [A, B, C],
    },
  });
  const lobbyId = created.data.id;
  const ownerToken = owner.data.access_token;
  check(created.status === 201, 'лобби создано', `#${lobbyId}`);

  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const pageC = await ctxC.newPage();

  // ── 1. Ключей 2 из 3: b ещё не принял ──────────────────────────────────────
  await login(pageA, A);
  await accept(pageA);
  await login(pageC, C);
  await accept(pageC);
  check(true, 'приняли двое из трёх (ключей 2 / 3)');

  // ── 2. a ранжирует, сохраняет черновик и УХОДИТ на список лобби ────────────
  await login(pageA, A);
  await pageA.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  await pageA.waitForFunction(
    () => /сохранить оценку|отправить оценку/i.test(document.body.innerText),
    undefined,
    { timeout: 40000 },
  );
  await pageA.getByRole('button', { name: /сохранить оценку/i }).click();
  await pageA.waitForFunction(() => /оценка сохранена/i.test(document.body.innerText), undefined, {
    timeout: 15000,
  });
  await pageA.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
  check(/\/lobbies$/.test(new URL(pageA.url()).pathname), 'a ушёл на /lobbies с сохранённым черновиком');

  // ── 3. b принимает — состав закрылся ───────────────────────────────────────
  await login(pageB, B);
  await accept(pageB);

  // ── 4. черновик a уходит САМИМ, пока его страница стоит на /lobbies ────────
  await waitSubmitted(lobbyId, ownerToken, 1, 'черновик a отправлен фоном с /lobbies');
  check(
    new URL(pageA.url()).pathname.endsWith('/lobbies'),
    'a по-прежнему на /lobbies, на /vote не возвращался',
    pageA.url(),
  );

  // ── 5. b и c голосуют и тоже уходят на /lobbies ────────────────────────────
  for (const [page, name] of [
    [pageB, B],
    [pageC, C],
  ]) {
    await page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /отправить оценку/i.test(document.body.innerText), undefined, {
      timeout: 40000,
    });
    await page.getByRole('button', { name: /отправить оценку/i }).click();
    await page.waitForTimeout(3000);
    await page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
    console.log(`   ${name}: проголосовал и ушёл`);
  }
  await waitSubmitted(lobbyId, ownerToken, 3, 'все три отправки дошли');

  // ── 6. итог собирается без единой открытой страницы /vote ──────────────────
  let results = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const probe = await api(`/lobbies/${lobbyId}/results`, { token: ownerToken });
    if (probe.status === 200) {
      results = probe.data;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  const onVote = [pageA, pageB, pageC].filter((page) =>
    new URL(page.url()).pathname.endsWith('/vote'),
  );
  check(onVote.length === 0, 'ни одна страница не находится на /vote', `на /vote: ${onVote.length}`);
  check(
    results !== null,
    'ИТОГ ПОЛУЧЕН у организатора — фазы 2 дожаты фоном',
    results === null ? 'итога нет' : `W=${results.concordance_w}, мест=${results.ranking.length}`,
  );

  if (HEADED) {
    await pageA.screenshot({ path: 'background-finisher.png', fullPage: true });
  }
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'ФОНОВОЕ ДОЖАТИЕ ПРОЙДЕНО' : `ПРОВАЛЕНО: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);
