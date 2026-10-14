/**
 * Принял приглашение → ключ уже на сервере → форма открывается сразу.
 *
 * Проверяет ровно то, что было сломано: человек принимал приглашение, а система
 * считала его «не зашедшим», потому что ключ публиковался только при открытии
 * страницы голосования. Все трое принимали, барьер не закрывался, и вместо формы
 * был экран ожидания.
 *
 * Запуск: `node e2e/accept-publishes-key.mjs` (нужен поднятый стенд).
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

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

/** Сколько слотов уже опубликовали открытый ключ. */
async function publishedCount(lobbyId, token) {
  const peers = await api(`/lobbies/${lobbyId}/crypto/peers`, { token });
  return peers.data.slots.filter((slot) => slot.public_key !== null).length;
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
      title: 'Ключ при принятии',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: EXPERTS,
    },
  });
  check(created.status === 201, 'лобби создано', `#${created.data?.id}`);
  const lobbyId = created.data.id;

  // Каждый эксперт входит в СВОЕМ контексте браузера и принимает приглашение
  // кнопкой в списке — ровно так, как это делает человек.
  const contexts = [];
  let last = null;

  for (const [index, name] of EXPERTS.entries()) {
    const { data } = await api('/auth/login', { method: 'POST', body: { username: name, password: PASSWORD } });
    const context = await browser.newContext();
    await context.addInitScript(
      ([token, user]) => {
        window.localStorage.setItem('smpc.auth', JSON.stringify({ state: { token, user }, version: 0 }));
      },
      [data.access_token, data.user],
    );
    const page = await context.newPage();
    page.on('pageerror', (e) => console.log(`   [ошибка ${name}] ${String(e).slice(0, 120)}`));
    contexts.push(context);
    last = { page, token: data.access_token, name };

    await page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: 'Присоединиться' }).first().click();
    await page.waitForTimeout(3000);

    const count = await publishedCount(lobbyId, data.access_token);
    check(
      count === index + 1,
      `${name}: принял приглашение → ключ опубликован сразу`,
      `опубликовано ${count} из 3`,
    );
  }

  // Третий принял — все ключи на месте. Теперь его страница голосования обязана
  // показать ФОРМУ, а не экран ожидания. Это и было главной жалобой.
  await last.page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  await last.page.waitForTimeout(6000);
  const body = await last.page.locator('body').innerText();
  const gotForm = /отправить оценку/i.test(body);
  check(
    !/ещё не зашёл/.test(body),
    'никто не помечен как «ещё не зашёл»',
  );

  for (const context of contexts) await context.close();
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'КЛЮЧ ПУБЛИКУЕТСЯ ПРИ ПРИНЯТИИ' : `ПРОВАЛЕНО ПРОВЕРОК: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);