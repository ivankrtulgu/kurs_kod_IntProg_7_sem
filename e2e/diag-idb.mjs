/**
 * Диагностика: что реально лежит в IndexedDB после принятия приглашения и что
 * происходит при возврате на страницу голосования.
 *
 * Печатает ключи обоих хранилищ (`keypairs`, `sealed`) и опубликованный на
 * сервере открытый ключ слота. Если после принятия `keypairs` пуст, значит пара
 * создаётся, но на диск не попадает, — тогда при возврате генерируется новая, она
 * не совпадает с серверной, и появляется «ключ потерян».
 *
 * Запуск: `node e2e/diag-idb.mjs`
 */

const CHROME =
  'C:\\Users\\iva\\AppData\\Local\\ms-playwright\\chromium-1243\\chrome-win64\\chrome.exe';
const BASE = 'http://localhost';
const API = `${BASE}/api`;
const PASSWORD = 'demo-2024-pass';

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
const EXPERT = `e1_${stamp}`;

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

async function dumpIdb(page) {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open('smpc-expert-session');
        request.onerror = () => resolve({ error: String(request.error) });
        request.onsuccess = () => {
          const db = request.result;
          const stores = Array.from(db.objectStoreNames);
          const out = {};
          let pending = stores.length;
          if (pending === 0) {
            resolve({ stores, data: out });
            return;
          }
          for (const store of stores) {
            const get = db.transaction(store, 'readonly').objectStore(store).getAllKeys();
            get.onsuccess = () => {
              out[store] = get.result;
              pending -= 1;
              if (pending === 0) resolve({ stores, data: out });
            };
            get.onerror = () => {
              out[store] = 'ОШИБКА';
              pending -= 1;
              if (pending === 0) resolve({ stores, data: out });
            };
          }
        };
      }),
  );
}

async function login(username) {
  const { data } = await api('/auth/login', { method: 'POST', body: { username, password: PASSWORD } });
  return data;
}

async function session(context, username) {
  const data = await login(username);
  await context.addInitScript(
    ([token, user]) => {
      window.localStorage.setItem('smpc.auth', JSON.stringify({ state: { token, user }, version: 0 }));
    },
    [data.access_token, data.user],
  );
  return data;
}

try {
  for (const name of [OWNER, EXPERT]) {
    await api('/auth/register', { method: 'POST', body: { username: name, password: PASSWORD } });
  }
  const owner = await login(OWNER);
  const created = await api('/lobbies', {
    method: 'POST',
    token: owner.access_token,
    body: {
      title: 'Диагностика IndexedDB',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: [EXPERT],
    },
  });
  const lobbyId = created.data.id;
  console.log(`лобби #${lobbyId}`);

  // ── Принятие приглашения через интерфейс ───────────────────────────────────
  const context = await browser.newContext();
  const expert = await session(context, EXPERT);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log(`   [ошибка] ${String(e).slice(0, 160)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.log(`   [консоль] ${msg.text().slice(0, 160)}`);
  });
  await page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  console.log('до нажатия:', JSON.stringify(await dumpIdb(page)));

  await page.getByRole('button', { name: 'Присоединиться' }).first().click();
  await page.waitForTimeout(4000);
  console.log('после принятия:', JSON.stringify(await dumpIdb(page)));

  const slots = await api(`/lobbies/${lobbyId}/slots`, { token: expert.access_token });
  const mine = slots.data?.slots?.find((slot) => slot.slot_index === slots.data.my_slot);
  console.log(`серверный ключ слота: ${String(mine?.public_key).slice(0, 24)}`);

  // ── Возврат: закрываем вкладку и заходим снова ─────────────────────────────
  await page.close();
  const back = await browser.newContext();
  await session(back, EXPERT);
  const page2 = await back.newPage();
  page2.on('pageerror', (e) => console.log(`   [ошибка2] ${String(e).slice(0, 160)}`));
  await page2.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  await page2.waitForTimeout(7000);
  console.log('на возврате:', JSON.stringify(await dumpIdb(page2)));
  const text = (await page2.locator('body').innerText()).replace(/\s+/g, ' ');
  console.log(`экран: ${text.slice(0, 260)}`);

  await back.close();
} finally {
  await browser.close();
}
