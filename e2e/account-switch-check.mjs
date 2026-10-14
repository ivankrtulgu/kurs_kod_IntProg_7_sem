/**
 * Смена аккаунта в одном браузере не должна ломать голосование.
 *
 * Воспроизводит ровно то, что видели: зайти в один аккаунт, открыть лобби,
 * выйти, войти в другой — и получить «Это голосование не завершится… Из прежней
 * оценки восстановить ничего нельзя».
 *
 * Причина была в том, что `expertSession` живёт в памяти модуля и не
 * переживает logout: приватный ключ ПЕРВОГО аккаунта оставался в памяти и
 * выдавался второму как «свой». Сервер видел на слоте чужой открытый ключ и
 * отвечал отказом, а человек вместо формы голосования получал экран «ключ
 * потерян».
 *
 * Запуск: `node e2e/account-switch-check.mjs` (нужен поднятый стенд).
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
const A = `a1_${stamp}`;
const B = `b1_${stamp}`;

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });

try {
  for (const name of [OWNER, A, B]) {
    await api('/auth/register', { method: 'POST', body: { username: name, password: PASSWORD } });
  }
  const ownerLogin = await api('/auth/login', {
    method: 'POST',
    body: { username: OWNER, password: PASSWORD },
  });
  const ownerToken = ownerLogin.data.access_token;

  const created = await api('/lobbies', {
    method: 'POST',
    token: ownerToken,
    body: {
      title: 'Смена аккаунта',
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

  // Один контекст браузера — как у человека: переключение аккаунтов без
  // закрытия браузера.
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('pageerror', (error) => console.log(`   [ошибка страницы] ${String(error).slice(0, 140)}`));

  const loginAs = async (username) => {
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
    const login = await api('/auth/login', { method: 'POST', body: { username, password: PASSWORD } });
    await page.evaluate(
      ([token, user]) => {
        window.localStorage.setItem('smpc.auth', JSON.stringify({ state: { token, user }, version: 0 }));
      },
      [login.data.access_token, login.data.user],
    );
  };

  // ── Первый аккаунт открывает страницу голосования ─────────────────────────
  await loginAs(A);
  await page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  const firstBody = await page.locator('body').innerText();
  check(
    !/Ключ потерян|восстановить ничего нельзя/.test(firstBody),
    'первый аккаунт: страница голосования без «ключ потерян»',
  );

  // ── Выход и вход во второй аккаунт ─────────────────────────────────────────
  await loginAs(B);
  await page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  // Страница после смены аккаунта сначала отдаёт скелетон: ключ генерируется заново,
  // а это занимает время. Фиксированная пауза была ненадёжна, поэтому ждём
  // появления одного из состояний — экран ожидания или форма (её кнопка теперь
  // «Сохранить оценку», пока не собрался полный состав).
  const rendered = await page
    .waitForFunction(
      () => {
        const text = document.body.innerText;
        return /Отправить оценку|Сохранить оценку|Ещё не все начали|Голосование недоступно/i.test(
          text,
        );
      },
      undefined,
      { timeout: 30000 },
    )
    .then(() => true)
    .catch(() => false);
  const secondBody = await page.locator('body').innerText();

  check(
    !/восстановить ничего нельзя/.test(secondBody),
    'второй аккаунт: НЕ показан экран «ключ потерян»',
    secondBody.slice(0, 90).replace(/\s+/g, ' '),
  );
  check(
    !secondBody.includes(A),
    'второй аккаунт не видит имени первого (утечек нет)',
  );

  const hasForm =
    /Отправить оценку/i.test(secondBody) ||
    /Сохранить оценку/i.test(secondBody) ||
    /Ещё не все начали/i.test(secondBody);
  check(
    rendered && hasForm,
    'второй аккаунт видит нормальный экран ожидания или формы',
    page.url().replace(BASE, ''),
  );

  // Список лобби второго аккаунта не должен содержать чужих данных.
  await page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const listBody = await page.locator('body').innerText();
  check(!listBody.includes(A), 'в списке лобби нет имени первого аккаунта');

  await context.close();
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'СМЕНА АККАУНТА БЕЗОПАСНА' : `ПРОВАЛЕНО ПРОВЕРОК: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);