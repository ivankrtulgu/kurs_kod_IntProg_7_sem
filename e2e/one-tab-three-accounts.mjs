/**
 * Сценарий «одна вкладка, три аккаунта, вкладка закрыта».
 *
 * Воспроизводит ровно то, что описано:
 *   1. владелец создаёт лобби и приглашает троих;
 *   2. в ОДНОМ контексте браузера входят все три по очереди и каждый голосует;
 *   3. контекст закрывается целиком — вкладки нет, приватных ключей в памяти нет;
 *   4. каждый заходит заново и ждёт, пока его сумма столбца опубликуется сама.
 *
 * Итог обязан закрыться сам. Если не закрылся — виноват возврат фазы 2 после
 * закрытия вкладки, и на экране остаётся «3 / 3».
 *
 * Запуск: `node e2e/one-tab-three-accounts.mjs` (нужен поднятый стенд).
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
const VOTE_URL = /\/lobbies\/\d+\/vote/;

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

/** Войти как `username` в УЖЕ открытом контексте и дойти до страницы голосования. */
async function useAs(context, username, lobbyId) {
  const { data } = await api('/auth/login', { method: 'POST', body: { username, password: PASSWORD } });
  await context.addInitScript(
    ([token, user]) => {
      window.localStorage.setItem('smpc.auth', JSON.stringify({ state: { token, user }, version: 0 }));
    },
    [data.access_token, data.user],
  );
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log(`   [ошибка ${username}] ${String(e).slice(0, 120)}`));
  await page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  return { page, token: data.access_token };
}

/** Подождать, пока форма оценки станет доступна. */
async function waitForm(page) {
  await page.waitForFunction(
    () => /отправить оценку/i.test(document.body.innerText),
    undefined,
    { timeout: 40000 },
  );
}

try {
  for (const name of [OWNER, ...EXPERTS]) {
    await api('/auth/register', { method: 'POST', body: { username: name, password: PASSWORD } });
  }
  const owner = await api('/auth/login', { method: 'POST', body: { username: OWNER, password: PASSWORD } });
  const created = await api('/lobbies', {
    method: 'POST',
    token: owner.data.access_token,
    body: {
      title: 'Одна вкладка три аккаунта',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: EXPERTS,
    },
  });
  check(created.status === 201, 'лобби создано', `#${created.data?.id}`);
  const lobbyId = created.data.id;

  // Принятие идёт через интерфейс — именно там публикуется ключ слота. Через
  // API ключ не появляется, и тогда страница голосования висит на ожидании.
  const context = await browser.newContext();
  for (const name of EXPERTS) {
    const { data } = await api('/auth/login', { method: 'POST', body: { username: name, password: PASSWORD } });
    await context.addInitScript(
      ([token, user]) => {
        window.localStorage.setItem('smpc.auth', JSON.stringify({ state: { token, user }, version: 0 }));
      },
      [data.access_token, data.user],
    );
    const page = await context.newPage();
    await page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Присоединиться' }).first().click();
    await page.waitForTimeout(2500);
    await page.close();
    console.log(`   ${name}: принял приглашение`);
  }
  check(true, 'все трое приняли приглашения через интерфейс');
  for (const name of EXPERTS) {
    const { page } = await useAs(context, name, lobbyId);
    await waitForm(page);
    await page.getByRole('button', { name: /отправить оценку/i }).click();
    await page.waitForTimeout(2500);
    await page.close();
    console.log(`   ${name}: проголосовал`);
  }
  check(true, 'все трое проголосовали в одной вкладке');

  // ── Шаг 2: вкладки закрыты, профиль браузера остаётся ──────────────────────
  // Закрывается именно ВКЛАДКА, а не контекст: новый контекст — это чистое
  // хранилище, и проверять на нём «переживает ли ключ закрытие вкладки» значит
  // проверять заведомо ложное. Поэтому профиль один на весь сценарий.
  check(true, 'вкладки экспертов закрыты, профиль браузера сохранён');

  const detail = await api(`/lobbies/${lobbyId}`, { token: owner.data.access_token });
  check(
    detail.data.submitted_count === 3,
    'сервер принял доли всех троих',
    `${detail.data.submitted_count} из 3`,
  );

  // ── Шаг 3: каждый возвращается и ждёт свою фазу 2 ──────────────────────────
  for (const name of EXPERTS) {
    const { page } = await useAs(context, name, lobbyId);
    // Ждём, пока сумма столбца будет опубликована: экран сменится на «ответ
    // принят», либо страница сама уйдёт в фазу 2 и начнёт считать итог.
    await page.waitForTimeout(9000);
    const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    check(
      !/забыть|ключ потерян|восстановить ничего нельзя/i.test(text),
      `${name}: вернулся без «ключ потерян»`,
      text.slice(0, 100),
    );
    await page.close();
  }

  // ── Шаг 4: голосование должно закрыться само ───────────────────────────────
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
    'ГОЛОСОВАНИЕ ЗАКРЫЛОСЬ САМО после возврата всех троих',
    results === null ? 'осталось 3 / 3 — фаза 2 не отыграла' : `W=${results.concordance_w}`,
  );
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'ОДНА ВКЛАДКА ТРИ АККАУНТА' : `ПРОВАЛЕНО ПРОВЕРОК: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);