/**
 * Сквозной прогон в настоящем браузере: регистрация -> контакты -> лобби ->
 * приглашения -> вход по одноразовой ссылке -> голосование -> итоги.
 *
 * Отдельный файл, а не `*.spec.ts`, потому что MCP-вызовы упираются в таймаут около
 * тридцати секунд, а полный цикл с тремя экспертами длиннее. Скрипт идёт обычным
 * `node`, без ограничения и без тестового раннера.
 *
 * Запуск:
 *   node e2e/manual-browser-check.mjs
 *
 * Требует поднятый стенд (`docker compose up -d`) и Chromium из
 * `C:\Users\iva\AppData\Local\ms-playwright\chromium-1243\chrome-win64\chrome.exe`
 * (headless shell не установлен, поэтому путь к полному Chromium задан явно).
 */

import { chromium } from 'playwright';

const BASE = process.env.SMPC_BASE ?? 'http://localhost';
const API = `${BASE}/api`;
const CHROME =
  process.env.CHROMIUM_PATH ??
  'C:\\Users\\iva\\AppData\\Local\\ms-playwright\\chromium-1243\\chrome-win64\\chrome.exe';
const PASSWORD = 'correct-horse-9';
const ALTERNATIVES = ['Постгрес', 'Монгодб', 'Sqlite'];

const stamp = Date.now().toString().slice(-8);
const OWNER = `own_${stamp}`;
const EXPERTS = [`ex1_${stamp}`, `ex2_${stamp}`, `ex3_${stamp}`];

let failed = 0;
const check = (ok, what, detail = '') => {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed += 1;
};

async function api(path, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, data: await response.json().catch(() => null) };
}

/** Кладёт сессию в localStorage, чтобы не кликать форму входа трижды. */
async function openAs(browser, username, password = PASSWORD) {
  const { data } = await api('/auth/login', {
    method: 'POST',
    body: { username, password },
  });
  const context = await browser.newContext();
  await context.addInitScript(
    ([token, user]) => {
      window.localStorage.setItem('smpc.auth', JSON.stringify({ state: { token, user }, version: 0 }));
    },
    [data.access_token, data.user],
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => console.log(`   [ошибка страницы ${username}] ${String(error).slice(0, 120)}`));
  return { context, page, token: data.access_token, user: data.user };
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
try {
  // ── 1. Регистрация и вход ───────────────────────────────────────────────────
  for (const nick of [OWNER, ...EXPERTS]) {
    await api('/auth/register', { method: 'POST', body: { username: nick, password: PASSWORD } });
  }
  const owner = await openAs(browser, OWNER);
  console.log(`\n1. Регистрация: ${OWNER} + ${EXPERTS.length} эксперта`);

  // ── 2. Контакты: запрос, входящий, одобрение ────────────────────────────────
  await owner.page.goto(`${BASE}/contacts`, { waitUntil: 'domcontentloaded' });
  for (const nick of EXPERTS) {
    await owner.page.getByRole('textbox', { name: 'Добавить человека' }).fill(nick);
    await owner.page.getByRole('button', { name: 'Отправить запрос' }).click();
    await owner.page.waitForTimeout(400);
  }
  check(
    (await owner.page.locator('.caps', { hasText: 'вы отправили' }).count()) === 1,
    'исходящие запросы показаны',
  );

  const incomingSeen = [];
  for (const nick of EXPERTS) {
    const ex = await openAs(browser, nick);
    await ex.page.goto(`${BASE}/contacts`, { waitUntil: 'domcontentloaded' });
    await ex.page.waitForTimeout(500);
    incomingSeen.push((await ex.page.getByRole('button', { name: 'Одобрить' }).count()) === 1);
    await ex.page.getByRole('button', { name: 'Одобрить' }).click();
    await ex.page.waitForTimeout(600);
    check(
      (await ex.page.locator('table tbody tr', { hasText: OWNER }).count()) === 1,
      `${nick} одобрил и видит контакт без перезагрузки`,
    );
    await ex.context.close();
  }
  check(incomingSeen.every(Boolean), 'входящий запрос виден каждому адресату');

  await owner.page.reload({ waitUntil: 'domcontentloaded' });
  await owner.page.waitForTimeout(700);
  const chips = await owner.page.locator('table tbody tr').count();
  check(chips === 3, 'у владельца 3 подтверждённых контакта', `строк: ${chips}`);

  // ── 3. Создание лобби через интерфейс, чипами из контактов ─────────────────
  await owner.page.goto(`${BASE}/lobbies/new`, { waitUntil: 'domcontentloaded' });
  await owner.page.getByRole('button', { name: 'Добавить альтернативу' }).click();
  await owner.page.locator('#lobby-title').fill('Сквозной прогон');
  const altFields = owner.page.locator('.edit-list .edit-row input.input');
  for (const [index, name] of ALTERNATIVES.entries()) await altFields.nth(index).fill(name);
  for (const nick of EXPERTS) {
    await owner.page
      .locator('table tbody tr')
      .filter({ hasText: nick })
      .getByRole('button', { name: 'Пригласить' })
      .click();
  }
  const inviteField = await owner.page.locator('#lobby-invite').inputValue();
  check(inviteField.split(/\s+/).length === 3, 'чипы контактов подставили три ID', inviteField);

  await owner.page.getByRole('button', { name: 'Создать лобби' }).click();
  await owner.page.waitForURL(/\/lobbies\/\d+$/, { timeout: 15000 });
  const lobbyId = Number(owner.page.url().split('/').pop());
  check(Number.isInteger(lobbyId), 'лобби создано', `#${lobbyId}`);

  // ── 4. Разделение списка лобби ────────────────────────────────────────────
  await owner.page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
  await owner.page.waitForTimeout(700);
  const ownerSections = await owner.page.locator('.section-title').allInnerTexts();
  check(
    ownerSections.join('|') === 'Созданные мной',
    'у владельца список разделён и лобби в «Созданные мной»',
    ownerSections.join('|'),
  );

  // ── 5. Приглашения и вход по одноразовой ссылке ────────────────────────────
  const { data: detail } = await api(`/lobbies/${lobbyId}`, { token: owner.token });
  const tokens = Object.fromEntries(detail.invitations.map((i) => [i.username, i.invite_token]));

  const experts = [];
  for (const nick of EXPERTS) {
    const ex = await openAs(browser, nick);
    await ex.page.goto(`${BASE}/join?lobby=${lobbyId}&token=${tokens[nick]}`, {
      waitUntil: 'domcontentloaded',
    });
    await ex.page.waitForTimeout(1200);
    experts.push({ ...ex, nick });
  }
// Эксперт, вошедший по приглашению, обязан увидеть лобби у себя в списке —
// ровно в разделе «Участвую», а не в «Созданные мной».
const joined = experts[0];
await joined.page.goto(`${BASE}/lobbies`, { waitUntil: 'domcontentloaded' });
await joined.page.waitForTimeout(800);
const expertSections = await joined.page.locator('.section-title').allInnerTexts();
check(
  expertSections.includes('Участвую') &&
    (await joined.page.locator('.lobby-card__title').count()) === 1,
  'эксперт видит лобби в разделе «Участвую»',
  expertSections.join('|'),
);

  // ── 6. Голосование ───────────────────────────────────────────────────────
  // `/vote` открывает форму сам. Раньше он уводил на детальную страницу, и кнопка
  // «Голосовать» была единственным путём внутрь — но и она вела в тот же редирект,
  // то есть голосование было недостижимо ни через одну ссылку.
  //
  // Перезагружать страницу здесь НЕЛЬЗЯ: приватный ключ живёт только в памяти вкладки,
  // и перезагрузка равносильна его потере — приложение справедливо показывает «нужно
  // начать заново». Поэтому просто ждём, пока опрос соберёт все ключи.
  for (const ex of experts) {
    await ex.page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
    await ex.page.waitForTimeout(2000);
  }

  const submit = experts[0].page.getByRole('button', { name: /Отправить оценку/ });
  await submit.first().waitFor({ state: 'visible', timeout: 45000 });

  const { data: peers } = await api(`/lobbies/${lobbyId}/crypto/peers`, { token: experts[0].token });
  check(
    peers.slots.every((s) => s.public_key !== null),
    'ключи всех слотов опубликованы',
    peers.slots.map((s) => `${s.slot_index}:${s.public_key ? 'KEY' : 'нет'}`).join(' '),
  );

  // Форма открывается не мгновенно: после `goto` страница опрашивает сервер, и кнопка
  // появляется, только когда барьер состава закрыт. Раньше проверка спрашивала
  // `count()` сразу после фиксированных 2 с и сообщала «форм нет» у того эксперта,
  // чей опрос просто не успел завершиться — а не о реальной поломке. Поэтому ждём
  // каждую кнопку по отдельности и кликаем её тем же ожиданием: проверка и действие
  // больше не расходятся.
  const submitted = [];
  for (const ex of experts) {
    const button = ex.page.getByRole('button', { name: /Отправить оценку/ });
    try {
      await button.waitFor({ state: 'visible', timeout: 45000 });
      await ex.page.waitForFunction(
        () => {
          const target = [...document.querySelectorAll('button')].find((node) =>
            /Отправить оценку/.test(node.textContent ?? ''),
          );
          return target instanceof HTMLButtonElement && !target.disabled;
        },
        undefined,
        { timeout: 20000 },
      );
      submitted.push(`${ex.nick}=true`);
      await button.click();
    } catch (error) {
      submitted.push(`${ex.nick}=false (${String(error).split('\n')[0]})`);
    }
  }
  check(
    submitted.every((s) => s.endsWith('=true')),
    'форма оценки доступна всем трём',
    submitted.join(' '),
  );
  const blobs = await api(`/lobbies/${lobbyId}/shares/inbox`, { token: experts[1].token });
  check(blobs.status === 200, 'слоты приняли конверты', `HTTP ${blobs.status}`);

  // ── 7. Фаза 2 и итоги ─────────────────────────────────────────────────────
  let results = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await owner.page.waitForTimeout(1000);
    const probe = await api(`/lobbies/${lobbyId}/results`, { token: owner.token });
    if (probe.status === 200) {
      results = probe.data;
      break;
    }
  }
  if (results === null) {
    check(false, 'итоги опубликованы', 'не дождались за 40 с');
  } else {
    check(true, 'итоги опубликованы', `статус ${results.lobby_id}`);
    console.log('     суммы:  ', JSON.stringify(results.totals));
    console.log('     W:      ', results.concordance_w);
    console.log('     порядок:', results.ranking.map((r) => r.name).join(' > '));
    const leaked = JSON.stringify(results).match(/expert|ex1_|ex2_|ex3_/g);
    check(leaked === null, 'в итогах нет имён экспертов (оценки не раскрыты)');
  }

  for (const ex of experts) await ex.context.close();
} finally {
  await browser.close();
}

console.log(`\n${failed === 0 ? 'ВСЁ ЗЕЛЁНОЕ' : `ПРОВАЛЕНО ПРОВЕРОК: ${failed}`}`);
process.exit(failed === 0 ? 0 : 1);