/**
 * Ключ слота переживает перезагрузку страницы и смену аккаунта.
 *
 * Жаловались на то, что эксперт, проголосовав и уйдя, при возвращении получает
 * «Ключ потерян»: приватный ключ жил только в памяти вкладки, он создаётся с
 * `extractable = false` и потому не кладётся в localStorage. IndexedDB умеет
 * хранить объект `CryptoKey` как есть и при этом оставляет его нечитаемым.
 *
 * Проверяется поведение, а не тексты ошибок:
 *   1. после `page.reload()` страница НЕ показывает «ключ потерян»;
 *   2. после `page.reload()` набор опубликованных ключей НЕ изменился — значит
 *      пара была восстановлена из хранилища, а не создана заново;
 *   3. вход под другим аккаунтом не ломает сессию первого;
 *   4. возврат к первому аккаунту: ключ тот же.
 *
 * Запуск: `node e2e/key-persistence-check.mjs` (нужен поднятый стенд).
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
const A = `ka_${stamp}`;
const B = `kb_${stamp}`;

/** Ждём любого из состояний страницы голосования (надписи на кнопках рендерятся
 *  в верхнем регистре через CSS, поэтому совпадение регистронезависимо). */
async function waitVoting(page) {
  await page.waitForFunction(
    () =>
      /Отправить оценку|Сохранить оценку|Ещё не все начали|Голосование недоступно/i.test(
        document.body.innerText,
      ),
    undefined,
    { timeout: 30000 },
  );
}

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

try {
  for (const name of [OWNER, A, B]) {
    await api('/auth/register', { method: 'POST', body: { username: name, password: PASSWORD } });
  }
  const owner = await api('/auth/login', { method: 'POST', body: { username: OWNER, password: PASSWORD } });
  const created = await api('/lobbies', {
    method: 'POST',
    token: owner.data.access_token,
    body: {
      title: 'Ключ переживает перезагрузку',
      voting_type: 'ranking',
      alternatives: ['Alpha', 'Beta', 'Gamma'],
      experts_required: 3,
      invited_usernames: [A, B],
      open_links: 1,
    },
  });
  check(created.status === 201, 'лобби создано', `#${created.data?.id}`);
  const lobbyId = created.data.id;

  for (const name of [A, B]) {
    const { data } = await api('/auth/login', { method: 'POST', body: { username: name, password: PASSWORD } });
    await api(`/lobbies/${lobbyId}/accept-invitation`, { method: 'POST', token: data.access_token });
  }

  const openAs = async (username) => {
    const { data } = await api('/auth/login', { method: 'POST', body: { username, password: PASSWORD } });
    const context = await browser.newContext();
    await context.addInitScript(
      ([token, user]) => {
        window.localStorage.setItem('smpc.auth', JSON.stringify({ state: { token, user }, version: 0 }));
      },
      [data.access_token, data.user],
    );
    const page = await context.newPage();
    return { context, page, token: data.access_token };
  };

  /** Набор опубликованных открытых ключей: сравнение не зависит от имён слотов. */
  const publishedKeys = async (token) => {
    const peers = await api(`/lobbies/${lobbyId}/crypto/peers`, { token });
    return peers.data.slots
      .map((slot) => slot.public_key)
      .filter((value) => value !== null)
      .sort();
  };
  const sameKeys = (a, b) => a.join('|') === b.join('|');

  // ── Первый аккаунт открывает страницу ─────────────────────────────────────
  const first = await openAs(A);
  await first.page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  await waitVoting(first.page);
  // Экран ожидания рисуется ДО того, как публикация ключа уйдёт на сервер, поэтому
  // без ожидания ключ ещё был бы пуст и сравнение ниже проверяло бы пустоту.
  let keysBefore = await publishedKeys(first.token);
  for (let attempt = 0; attempt < 20 && keysBefore.length === 0; attempt += 1) {
    await first.page.waitForTimeout(500);
    keysBefore = await publishedKeys(first.token);
  }
  check(keysBefore.length > 0, 'ключ опубликован при первом открытии', `${keysBefore.length} ключей`);
  // ── Перезагрузка страницы ──────────────────────────────────────────────────
  await first.page.reload({ waitUntil: 'domcontentloaded' });
  await waitVoting(first.page);
  const afterReload = await first.page.locator('body').innerText();
  check(!/восстановить ничего нельзя/.test(afterReload), 'после ПЕРЕЗАГРУЗКИ нет «ключ потерян»');
  const keysAfter = await publishedKeys(first.token);
  check(
    sameKeys(keysAfter, keysBefore),
    'после перезагрузки ключи ТЕ ЖЕ — пара восстановлена, а не создана заново',
    sameKeys(keysAfter, keysBefore) ? '' : 'набор открытых ключей изменился',
  );
  // Контекст первого аккаунта НЕ закрываем: возврат ниже должен произойти в том
  // же браузерном профиле, иначе IndexedDB пусто и ключ честно создаётся заново.

  // ── Чужой аккаунт в отдельном браузере ─────────────────────────────────────
  const second = await openAs(B);
  await second.page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  await waitVoting(second.page);
  const bBody = await second.page.locator('body').innerText();
  check(!/восстановить ничего нельзя/.test(bBody), 'второй аккаунт: без «ключ потерян»');
  await second.context.close();

  // ── Возврат к первому: тот же профиль, что и вначале ───────────────────────
  // Чужой вход добавляет собственный ключ второго аккаунта, поэтому набор вправе
  // вырасти. Проверяем ровно заявленное: ключ ПЕРВОГО аккаунта восстановлен тем же.
  await first.page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  await waitVoting(first.page);
  const backBody = await first.page.locator('body').innerText();
  check(!/восстановить ничего нельзя/.test(backBody), 'возврат к первому аккаунту: без «ключ потерян»');
  const keysBack = await publishedKeys(first.token);
  const firstKept = keysBefore.every((key) => keysBack.includes(key));
  check(
    firstKept,
    'ключ первого аккаунта не сменился после чужого входа',
    firstKept ? '' : 'набор открытых ключей изменился',
  );
  await first.context.close();
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'КЛЮЧ ПЕРЕЖИВАЕТ ПЕРЕЗАГРУЗКУ' : `ПРОВАЛЕНО ПРОВЕРОК: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);