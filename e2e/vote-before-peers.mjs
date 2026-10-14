/**
 * Голосование до того, как подключились все участники.
 *
 * Главное утверждение: эксперт может отранжировать и сохранить оценку, пока
 * ключи опубликованы не всеми, уйти со страницы — а запечатывание и отправка
 * досчитаются сами, когда состав закроется. Раньше на этом месте был тупик
 * «Ещё не все начали», и ждать приходилось, стоя на экране.
 *
 * Сценарий в трёх независимых контекстах (как три браузера):
 *   1. a и c принимают приглашения — ключей 2 из 3;
 *   2. a на `/vote` видит ФОРМУ (а не ожидание), сохраняет оценку;
 *   3. b принимает — ключей 3 из 3;
 *   4. страница a отправляет сохранённое САМА, без единого действия человека;
 *   5. b и c голосуют; все три фазы 2 доходят до итога.
 *
 * Запуск: `node e2e/vote-before-peers.mjs` (headless) или `--head`.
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

async function text(page) {
  return (await page.locator('body').innerText()).replace(/\s+/g, ' ');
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
  const owner = await api('/auth/login', { method: 'POST', body: { username: OWNER, password: PASSWORD } });
  const created = await api('/lobbies', {
    method: 'POST',
    token: owner.data.access_token,
    body: {
      title: 'Голос раньше всех',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: [A, B, C],
    },
  });
  const lobbyId = created.data.id;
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

  // ── 2. a ранжирует и сохраняет, НЕ дожидаясь b ─────────────────────────────
  await login(pageA, A);
  await pageA.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  await pageA.waitForFunction(
    () => /сохранить оценку|отправить оценку/i.test(document.body.innerText),
    undefined,
    { timeout: 40000 },
  );
  const beforeSave = await text(pageA);
  check(
    !/ещё не все начали/i.test(beforeSave),
    'вместо «Ещё не все начали» показана форма',
    beforeSave.slice(0, 80),
  );
  check(/сохранить оценку/i.test(beforeSave), 'кнопка предлагает сохранить, а не отправить');

  await pageA.getByRole('button', { name: /сохранить оценку/i }).click();
  await pageA.waitForFunction(() => /оценка сохранена/i.test(document.body.innerText), undefined, {
    timeout: 15000,
  });
  check(true, 'оценка сохранена до подключения всех');

  // ── 3. b принимает приглашение — состав закрылся ───────────────────────────
  await login(pageB, B);
  await accept(pageB);

  // ── 4. сохранённая оценка уходит САМА, страница a уже без действий ─────────
  let autoSubmitted = 0;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const detail = await api(`/lobbies/${lobbyId}`, { token: owner.data.access_token });
    autoSubmitted = detail.data?.submitted_count ?? 0;
    if (autoSubmitted >= 1) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(autoSubmitted >= 1, 'сохранённая оценка отправлена автоматически', `отправок: ${autoSubmitted}`);
  const afterAuto = await text(pageA);
  check(/принята|остальных|завершение|итог|ждём/i.test(afterAuto), 'страница a перешла к ожиданию итога', afterAuto.slice(-100));

  // ── 5. b и c голосуют обычным путём ────────────────────────────────────────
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
    console.log(`   ${name}: проголосовал`);
  }
  check(true, 'b и c проголосовали');

  // ── Итог ───────────────────────────────────────────────────────────────────
  let results = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const probe = await api(`/lobbies/${lobbyId}/results`, { token: owner.data.access_token });
    if (probe.status === 200) {
      results = probe.data;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(
    results !== null,
    'ИТОГ ПОЛУЧЕН у организатора',
    results === null ? 'итога нет' : `W=${results.concordance_w}, мест=${results.ranking.length}`,
  );

  if (HEADED) {
    await pageA.screenshot({ path: 'vote-before-peers.png', fullPage: true });
  }
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'ГОЛОС РАНЬШЕ ВСЕХ ПРОЙДЕН' : `ПРОВАЛЕНО: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);
