/**
 * Хелперы по интерфейсу. Каждый принимает `timeout` явным обязательным
 * параметром: таймаут, спрятанный в модуле, приводит к невоспроизводимым
 * падениям, потому что непонятно, где именно истекло ожидание.
 *
 * `waitForTimeout` не используется нигде — только ожидание конкретных
 * состояний через auto-retrying проверки Playwright.
 */

import type { Page } from '@playwright/test';

export const REGISTER_USERNAME = '#reg-username';
export const REGISTER_PASSWORD = '#reg-password';
export const REGISTER_CONFIRM = '#reg-confirm';
export const LOGIN_USERNAME = '#login-username';
export const LOGIN_PASSWORD = '#login-password';

export const LOBBY_TITLE = '#lobby-title';
export const LOBBY_DESCRIPTION = '#lobby-desc';
export const EXPERTS_REQUIRED = '#experts-required';

export const RANK_ROW = 'li.edit-row--drag';
export const RANK_UP_BUTTON = 'button[aria-label^="Поднять"]';

const REGISTER_SUBMIT = 'Зарегистрироваться';
const LOGIN_SUBMIT = 'Войти';
const CREATE_LOBBY_SUBMIT = 'Создать лобби';
const VOTE_OPEN = 'Голосовать';
// Тексты ниже сверялись с текущими компонентами. Интерфейс затем был упрощён до
// понятного обычному пользователю, и подписи сменились вместе с ним:
// PhaseOneForm — «Отправить оценку» (в ожидании «Отправляем…»),
// PhaseTwoPanel — «Ваш ответ принят», ResultsPage.tsx — h3 «Итоги сессии».
// Заголовок h1 на странице итогов — это НАЗВАНИЕ ЛОББИ, поэтому искать там
// «Итоговый рейтинг» бессмысленно: элемента с таким текстом в приложении нет.
//
// Обновлять эти строки придётся при каждом переименовании кнопки. Проверяется
// это само по себе: без прогона в браузере такие описки не видны.
const VOTE_SUBMIT = 'Отправить оценку';
const SEALED_HEADING = 'Ваш ответ принят';
const RESULTS_HEADING = 'Итоги сессии';

export async function openPath(page: Page, path: string, timeout: number): Promise<void> {
  await page.goto(path, { waitUntil: 'domcontentloaded', timeout });
}

/** Регистрация через UI: `register` в сторе сам логинит, поэтому сессия готова. */
export async function registerThroughUi(
  page: Page,
  username: string,
  password: string,
  timeout: number,
): Promise<void> {
  await openPath(page, '/register', timeout);
  await page.locator(REGISTER_USERNAME).fill(username, { timeout });
  await page.locator(REGISTER_PASSWORD).fill(password, { timeout });
  await page.locator(REGISTER_CONFIRM).fill(password, { timeout });
  await page.getByRole('button', { name: REGISTER_SUBMIT }).click({ timeout });
  await page.locator(REGISTER_SUBMIT).waitFor({ state: 'detached', timeout });
}

export async function loginThroughUi(
  page: Page,
  username: string,
  password: string,
  timeout: number,
): Promise<void> {
  await openPath(page, '/login', timeout);
  await page.locator(LOGIN_USERNAME).fill(username, { timeout });
  await page.locator(LOGIN_PASSWORD).fill(password, { timeout });
  await page.getByRole('button', { name: LOGIN_SUBMIT }).click({ timeout });
  await page.locator(LOGIN_PASSWORD).waitFor({ state: 'detached', timeout });
}

/**
 * Создание лобби через UI. Возвращает `id`, извлечённый из адреса после
 * редиректа: `LobbyPage` уже содержит рабочие ссылки на голосование и итоги.
 */
export async function createLobbyThroughUi(
  page: Page,
  input: {
    readonly title: string;
    readonly description: string;
    readonly alternatives: readonly string[];
    readonly expertsRequired: number;
    readonly invitedUsernames: readonly string[];
  },
  timeout: number,
): Promise<number> {
  await openPath(page, '/lobbies/new', timeout);
  await page.locator(LOBBY_TITLE).fill(input.title, { timeout });
  if (input.description !== '') {
    await page.locator(LOBBY_DESCRIPTION).fill(input.description, { timeout });
  }

  // «Строгое ранжирование» — первая карточка в radiogroup, но выбираем явно.
  await page.getByRole('radio', { name: /Строгое ранжирование/ }).check({ timeout });

  for (const [index, alternative] of input.alternatives.entries()) {
    const label = `Альтернатива ${index + 1}`;
    const field = page.getByLabel(label, { exact: true });
    // Форма стартует с двумя пустыми строками, поэтому поле `index + 1`
    // существует не всегда: проверяем наличие, а не количество полей.
    if ((await field.count()) === 0) {
      await page.getByRole('button', { name: '+ Добавить альтернативу' }).click({ timeout });
    }
    await field.fill(alternative, { timeout });
  }

  await page.locator(EXPERTS_REQUIRED).fill(String(input.expertsRequired), { timeout });

  for (const [index, username] of input.invitedUsernames.entries()) {
    const label = `Имя эксперта ${index + 1}`;
    if (index > 0) {
      await page.getByRole('button', { name: '+ Пригласить эксперта' }).click({ timeout });
    }
    await page.getByLabel(label, { exact: true }).fill(username, { timeout });
  }

  await page.getByRole('button', { name: CREATE_LOBBY_SUBMIT }).click({ timeout });
  // Роль + имя вместо `h1:has-text(...)`: движок has-text требует ровно одну
  // строку, а название лобби содержит пробелы и не экранируется в селекторе.
  await page.getByRole('heading', { level: 1, name: input.title }).waitFor({
    state: 'visible',
    timeout,
  });
  return lobbyIdFromUrl(page.url());
}

export function lobbyIdFromUrl(url: string): number {
  const matched = /\/lobbies\/(\d+)(?:\/|$)/.exec(url);
  if (matched === null) throw new Error(`Не удалось извлечь id лобби из URL: ${url}`);
  return Number(matched[1]);
}

/**
 * Одноразовые токены читаются из `title` элементов `.token`: в тексте лежит
 * усечённое значение, а полный токен доступен только в атрибуте.
 */
export async function readInvitationTokens(page: Page, timeout: number): Promise<readonly string[]> {
  const tokens = page.locator('.token');
  const count = await tokens.count();
  if (count < 1) throw new Error('Владелец не увидел ни одного приглашения');
  const out: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const title = await tokens.nth(index).getAttribute('title', { timeout });
    if (title === null || title === '') {
      throw new Error(`У элемента .token[${index}] нет атрибута title с полным токеном`);
    }
    out.push(title);
  }
  return out;
}

/** Активация приглашения: ссылки из контракта `/join?token=…` в UI недостаточно. */
export async function joinThroughUi(
  page: Page,
  lobbyId: number,
  inviteToken: string,
  timeout: number,
): Promise<void> {
  const target = `/join?lobby=${lobbyId}&token=${encodeURIComponent(inviteToken)}`;
  await openPath(page, target, timeout);
  await page.waitForURL(`**/lobbies/${lobbyId}`, { timeout });
}

/**
 * Переход на страницу ввода строго кнопкой «Голосовать», а не прямым `goto`.
 *
 * `useLobbiesStore` не персистится, поэтому при полной перезагрузке URL
 * `/lobbies/{id}/vote` компонент успевает отрендерить состояние
 * `lobby === null` раньше, чем эффект выставит `currentLoading`, и
 * `VotePage.tsx:49` редиректит на страницу лобби — голосование становится
 * недоступно (баг приложения, см. отчёт). Клик по кнопке выполняет
 * клиентский переход, при котором `current` уже заполнен.
 */
export async function openVotingPage(page: Page, lobbyId: number, timeout: number): Promise<void> {
  // `click` сам дождётся кнопки: до завершения загрузки лобби страница
  // показывает экран отказа, а не кнопку.
  await page.getByRole('button', { name: VOTE_OPEN, exact: true }).click({ timeout });
  await page.waitForURL(`**/lobbies/${lobbyId}/vote`, { timeout });
  await page.locator(RANK_ROW).first().waitFor({ state: 'visible', timeout });
}

/**
 * Довести страницу ДО этапа голосования, но НЕ ждать строки ранжирования.
 *
 * Зачем отдельная функция, если есть `openVotingPage`: открытый ключ слота
 * публикуется эффектом `usePeers` именно при монтировании `/vote`
 * (`usePeers.ts:198`), а контекст лобби — то, из чего строится соль KDF — выводится
 * только когда ключи собраны ВСЕ (`usePeers.ts:215`, `missing.length === 0`).
 * Поэтому строки ранжирования не появятся ни у кого, пока каждый эксперт не
 * откроет страницу. Сценарий, который открывает страницы по очереди и на каждой
 * ждёт `RANK_ROW`, упирается в таймаут: первый эксперт ждёт второго и третьего, а
 * они ещё не открывали страницу. Это взаимоблокировка структуры сценария, а не
 * сломанный селектор, и подбором текста её не лечится.
 *
 * Правильный порядок поэтому двухфазный:
 *   1. `enterVotingStage` для всех экспертов — каждый публикует свой ключ;
 *   2. `openVotingPage` для всех экспертов — теперь состав закрыт и строки есть.
 */
export async function enterVotingStage(page: Page, lobbyId: number, timeout: number): Promise<void> {
  await page.getByRole('button', { name: VOTE_OPEN, exact: true }).click({ timeout });
  await page.waitForURL(`**/lobbies/${lobbyId}/vote`, { timeout });
}

/**
 * Расставляет строки так, чтобы порядок на экране совпал с `target`.
 *
 * `RankingInput` хранит порядок строк, а ранг = позиция, поэтому «оценка
 * эксперта» задаётся именно перестановкой. Двигаем только вверх: кнопки
 * «Опустить» не нужны, потому что позиции обрабатываются слева направо.
 */
export async function applyRankOrder(
  page: Page,
  target: readonly string[],
  timeout: number,
): Promise<void> {
  const rowCount = await page.locator(RANK_ROW).count();
  if (rowCount !== target.length) {
    throw new Error(`Ожидалось ${target.length} строк ранжирования, найдено ${rowCount}`);
  }

  for (const [position, wanted] of target.entries()) {
    for (let guard = 0; guard < target.length; guard += 1) {
      const current = await indexOfAlternative(page, wanted, timeout);
      if (current === position) break;
      if (current < position) {
        throw new Error(
          `Альтернатива «${wanted}» оказалась выше позиции ${position} — только движение вверх`,
        );
      }
      await upButtonFor(page, wanted).click({ timeout });
      const moved = await indexOfAlternative(page, wanted, timeout);
      if (moved >= current) {
        throw new Error(`Кнопка «Поднять» не сдвинула «${wanted}»: было ${current}, стало ${moved}`);
      }
    }
  }

  const actual = await currentOrder(page, timeout);
  if (actual.join('|') !== target.join('|')) {
    throw new Error(`Порядок на экране [${actual.join(', ')}] не совпал с [${target.join(', ')}]`);
  }
}

export async function currentOrder(page: Page, timeout: number): Promise<string[]> {
  const rows = page.locator(RANK_ROW);
  const count = await rows.count();
  const out: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const text = (await rows.nth(index).innerText({ timeout })).replace(/\s+/g, ' ').trim();
    // Строка = [⠿] [позиция] [название] [↑] [↓]; имя — последний непустой сегмент
    // перед кнопками, поэтому отрезаем хвост с символами стрелок.
    const cleaned = text.replace(/[⠿↑↓]/g, '').trim();
    out.push(cleaned.replace(/^\d+\s+/, '').trim());
  }
  return out;
}

function upButtonFor(page: Page, alternative: string) {
  return page.locator(RANK_ROW).filter({ hasText: alternative }).first().locator(RANK_UP_BUTTON);
}

async function indexOfAlternative(page: Page, alternative: string, timeout: number): Promise<number> {
  const order = await currentOrder(page, timeout);
  const index = order.findIndex((item) => item.includes(alternative));
  if (index === -1) {
    throw new Error(`Альтернатива «${alternative}» не найдена среди строк [${order.join(', ')}]`);
  }
  return index;
}

/**
 * Отправка голоса: клик, затем ожидание публикации суммы столбца.
 *
 * Фаза 2 не требует нажатия — страница расшифровывает ящик слота и публикует `A_k`
 * сама, — поэтому признак успеха здесь один: заголовок «Сумма столбца опубликована».
 * Он появляется у каждого слота независимо от того, завершено ли лобби целиком.
 */
export async function submitVoteThroughUi(page: Page, timeout: number): Promise<void> {
  await page.getByRole('button', { name: VOTE_SUBMIT }).click({ timeout });
  await page.getByRole('heading', { name: SEALED_HEADING }).waitFor({ state: 'visible', timeout });
}

export async function openResultsPage(page: Page, lobbyId: number, timeout: number): Promise<void> {
  await openPath(page, `/lobbies/${lobbyId}/results`, timeout);
  await page.getByRole('heading', { name: RESULTS_HEADING }).waitFor({ state: 'visible', timeout });
}

export async function readResultTableOrder(page: Page, timeout: number): Promise<readonly string[]> {
  const header = page.getByRole('heading', { name: RESULTS_HEADING });
  await header.waitFor({ state: 'visible', timeout });
  const table = page.locator('table.table').first();
  const cells = table.locator('tbody tr td:nth-child(2)');
  const count = await cells.count();
  const out: string[] = [];
  for (let index = 0; index < count; index += 1) {
    out.push((await cells.nth(index).innerText({ timeout })).trim());
  }
  return out;
}
