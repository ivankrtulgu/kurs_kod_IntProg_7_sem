/**
 * Все четыре типа голосования в настоящем браузере.
 *
 * Предыдущий прогон закрывал ТОЛЬКО `ranking` — остальные три типа жили в
 * backend-тестах и никогда не открывались в UI. Этот скрипт проходит полный
 * цикл для каждого типа: создание лобби, вход трёх экспертов, заполнение формы
 * СВОЕГО типа, отправка, фаза 2, чтение итогов.
 *
 * Проверяется не просто «HTTP 200», а результат: суммы и порядок обязаны
 * совпасть с тем, что эксперты ввели руками. Иначе скрипт поймает молчаливо
 * неверную агрегацию.
 *
 * Отдельно проверяется конфиденциальность: ни одно имя эксперта не должно
 * появиться в ответе с итогами.
 *
 * Запуск: `node e2e/all-voting-types.mjs` (нужен поднятый `docker compose up`).
 */

const CHROME =
  'C:\\Users\\iva\\AppData\\Local\\ms-playwright\\chromium-1243\\chrome-win64\\chrome.exe';
const BASE = 'http://localhost';
const API = `${BASE}/api`;
const PASSWORD = 'correct-horse-9';

let failed = 0;
const run = process.hrtime.bigint();

function check(ok, label, detail = '') {
  if (ok) {
    console.log(`  OK   ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
  return ok;
}

/** Строки сравниваются как числа: ключи totals — строковые индексы. */
function totalsOf(raw) {
  return Object.keys(raw)
    .map(Number)
    .sort((a, b) => a - b)
    .map((index) => Number(raw[String(index)]));
}

async function api(path, { method = 'GET', body, token } = {}) {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}

async function openAs(browser, username) {
  const { data } = await api('/auth/login', {
    method: 'POST',
    body: { username, password: PASSWORD },
  });
  const context = await browser.newContext();
  // Токен кладём в localStorage ДО загрузки страницы: иначе приложение считает
  // пользователя анонимом, RequireAuth выкидывает на /login, и страница голосования
  // недостижима вовсе. Именно это делает рабочий скрипт ручной проверки.
  await context.addInitScript(
    ([token, user]) => {
      window.localStorage.setItem('smpc.auth', JSON.stringify({ state: { token, user }, version: 0 }));
    },
    [data.access_token, data.user],
  );
  const page = await context.newPage();
  page.on('pageerror', (error) =>
    console.log(`   [ошибка страницы ${username}] ${String(error).slice(0, 140)}`),
  );
  return { context, page, token: data.access_token, user: data.user, username };
}

/**
 * Поставить альтернативы в заданный порядок штатными кнопками перемещения.
 *
 * Перетаскивание мышью в автоматизации ненадёжно, поэтому порядок выставляется
 * кнопками «поднять выше»: каждую нужную альтернативу поднимаем, пока её
 * позиция не совпадёт с целевой. Сверка идёт по фактическому тексту строк, а не
 * вслепую — иначе промах остаётся незамеченным.
 */
async function setRankingOrder(page, order, alternatives) {
  for (let target = 0; target < order.length; target += 1) {
    const name = alternatives[order[target]];
    for (let guard = 0; guard < order.length + 2; guard += 1) {
      const rows = page.locator('.edit-row--drag');
      const texts = await rows.allInnerTexts();
      const current = texts.findIndex((text) => text.includes(name));
      if (current === -1 || current <= target) break;
      await page.locator(`button[aria-label="Поднять «${name}» выше"]`).click();
      await page.waitForTimeout(120);
    }
  }
}

/** То же для формы с ничьями: строки здесь `.tie-slot`, кнопки без имени. */
async function setTieOrder(page, order, alternatives) {
  for (let target = 0; target < order.length; target += 1) {
    const name = alternatives[order[target]];
    for (let guard = 0; guard < order.length + 2; guard += 1) {
      const slots = page.locator('.tie-slot');
      const count = await slots.count();
      let current = -1;
      for (let index = 0; index < count; index += 1) {
        if ((await slots.nth(index).innerText()).includes(name)) {
          current = index;
          break;
        }
      }
      if (current === -1 || current <= target) break;
      await slots.nth(current).locator('button[aria-label="Поднять выше"]').click();
      await page.waitForTimeout(120);
    }
  }
}

/**
 * Склеить ВСЕ перечисленные альтернативы в одну группу равных.
 *
 * Форма склеивает по одной альтернативе за раз: клик выбирает, клик по другой
 * альтернативе переносит ВЫБРАННУЮ в её группу. Поэтому наивный порядок
 * «выбрать якорь — присоединить» для тройки не работает: якорь оказывается
 * внутри уже созданной группы, и следующий клик лишь ВЫНИМАЕТ его обратно,
 * разваливая группу. Проверенная последовательность для трёх альтернатив
 * (a, b, c) — b,a → a,c → b,c, и она даёт одну группу из трёх:
 *
 *   b,a  →  [a,b] [c]
 *   a,c  →  [b] [c,a]
 *   b,c  →  [c,a,b]          ← все три вместе
 *
 * Порядок неочевиден, поэтому зафиксирован здесь явно и проверяется утверждением
 * о размере группы: «упростить» его до попарных кликов значит тихо вернуть баг,
 * который этот тест и ловит.
 */
async function tieAll(page, names) {
  if (names.length !== 3) throw new Error('tieAll рассчитан ровно на три альтернативы');
  const [a, b, c] = names;
  const chips = page.locator('.tie-slot__body .chip');
  const click = async (name) => {
    await chips.filter({ hasText: name }).first().click();
    await page.waitForTimeout(150);
  };
  for (const name of [b, a, a, c, b, c]) {
    await click(name);
  }
  const size = await page.locator('.tie-slot--tied .chip').count();
  if (size !== 3) {
    const slots = await page.locator('.tie-slot').allInnerTexts();
    throw new Error(`в группе ${size} элементов вместо 3; слоты: ${JSON.stringify(slots)}`);
  }
}

/**
 * Заполнить форму голосования СВОЕГО типа и отправить.
 *
 * Каждый тип требует принципиально разных действий, поэтому ветвление здесь
 * осознанное: общего способа «просто поставить оценки» у них нет.
 */
async function fillAndSubmit(page, { type, alternatives, picks }) {
  if (type === 'scores') {
    // Числовое поле у каждой альтернативы, подпись содержит её название.
    for (const [index, name] of alternatives.entries()) {
      const field = page.locator(`input[type="number"][aria-label*="${name}"]`).first();
      await field.fill(String(picks[index]));
    }
  } else if (type === 'single_choice') {
    const group = page.locator('[role="radiogroup"][aria-label*="Выбор"]');
    for (const index of picks) {
      await group.locator('input[type="radio"]').nth(index).check();
    }
  } else if (type === 'ranking_with_ties') {
    await setTieOrder(page, picks.order, alternatives);
    for (const group of picks.ties) {
      await tieAll(page, group.map((index) => alternatives[index]));
    }
  } else {
    await setRankingOrder(page, picks.order, alternatives);
  }

  const submit = page.getByRole('button', { name: /Отправить оценку/ });
  await submit.waitFor({ state: 'visible', timeout: 45000 });
  await page.waitForFunction(
    () => {
      const target = [...document.querySelectorAll('button')].find((node) =>
        /Отправить оценку/.test(node.textContent ?? ''),
      );
      return target instanceof HTMLButtonElement && !target.disabled;
    },
    undefined,
    { timeout: 20000 },
  );
  await submit.click();
}

/**
 * Полный цикл для одного типа голосования.
 *
 * `expectedTotals` — суммы, которые обязаны получиться из введённых оценок.
 * Порядок в ответе не сверяем с «правильным»: он зависит от типа (для ранга
 * меньше — лучше, для оценок больше — лучше), и сверка делается через totals.
 */
async function runType(browser, spec) {
  const { type, alternatives, picks, expectedTotals, expectedOrder } = spec;
  const stamp = `${type.slice(0, 3)}${run % 100000n}`;
  const ownerName = `own_${stamp}`;
  const expertNames = [`x1_${stamp}`, `x2_${stamp}`, `x3_${stamp}`];

  console.log(`\n== ${type} ==`);
  for (const name of [ownerName, ...expertNames]) {
    await api('/auth/register', { method: 'POST', body: { username: name, password: PASSWORD } });
  }

  const owner = await openAs(browser, ownerName);

  // Создаём лобби через интерфейс: селектор — value радиокнопки, он не зависит
  // от подписи, поэтому проверка переживает смену текстов.
  await owner.page.goto(`${BASE}/lobbies/new`, { waitUntil: 'domcontentloaded' });
  await owner.page.locator('#lobby-title').fill(`Проверка ${type}`);
  // Форма стартует с двумя строками; до трёх альтернатив доводим кнопкой,
  // иначе третий `.fill()` вечно ждёт несуществующего поля.
  while ((await owner.page.locator('.edit-list .edit-row input.input').count()) < alternatives.length) {
    await owner.page.getByRole('button', { name: 'Добавить альтернативу' }).click();
  }
  const altFields = owner.page.locator('.edit-list .edit-row input.input');
  for (const [index, name] of alternatives.entries()) await altFields.nth(index).fill(name);
  await owner.page.locator('input[name="voting-type"][value="' + type + '"]').check();

  if (type === 'scores') {
    // Границы шкалы задаёт владелец; их использует инвариант сумм.
    await owner.page.locator('#score-min').fill(String(spec.scoreMin));
    await owner.page.locator('#score-max').fill(String(spec.scoreMax));
  }

  // Селектор по id, а не по тексту подписи: подпись может меняться, id — нет.
  const inviteField = owner.page.locator('#lobby-invite');
  await inviteField.fill(expertNames.join(' '));
  await owner.page.getByRole('button', { name: /Создать лобби/ }).click();
  await owner.page.waitForURL(/\/lobbies\/\d+/, { timeout: 30000 });
  const lobbyId = Number(owner.page.url().match(/\/lobbies\/(\d+)/)[1]);
  if (!check(Number.isInteger(lobbyId), `лобби создано (${type})`, `#${lobbyId}`)) return;

  // Токены берём из API, а не из DOM: ссылка существует только в буфере обмена,
  // в разметке её нет (см. InvitationList), и искать её по `href` бессмысленно.
  const detail = await api(`/lobbies/${lobbyId}`, { token: owner.token });
  const invitations = detail.data?.invitations ?? [];
  if (!check(invitations.length >= 3, `выдано приглашений (${type})`, `${invitations.length}`)) return;

  const experts = [];
  for (const [index, invite] of invitations.slice(0, 3).entries()) {
    const expert = await openAs(browser, expertNames[index]);
    await expert.page.goto(
      `${BASE}/join?lobby=${lobbyId}&token=${encodeURIComponent(invite.invite_token)}`,
      { waitUntil: 'domcontentloaded' },
    );
    await expert.page.waitForTimeout(900);
    experts.push(expert);
  }

  // Каждый эксперт открывает свою страницу голосования. Перезагрузка запрещена:
  // приватный ключ живёт только в памяти вкладки.
  for (const expert of experts) {
    await expert.page.goto(`${BASE}/lobbies/${lobbyId}/vote`, { waitUntil: 'domcontentloaded' });
  }

  // Ключи публикуются асинхронно, поэтому опрашиваем, а не проверяем один раз:
  // мгновенная проверка давала ложный FAIL, хотя отправка оценок ниже проходит,
  // а она без полного набора ключей невозможна.
  let keysReady = false;
  for (let attempt = 0; attempt < 30 && !keysReady; attempt += 1) {
    const peers = await api(`/lobbies/${lobbyId}/crypto/peers`, { token: experts[0].token });
    keysReady = peers.data?.slots?.every((slot) => slot.public_key !== null) === true;
    if (!keysReady) await owner.page.waitForTimeout(1000);
  }
  check(keysReady, `ключи опубликованы (${type})`);

  const filled = [];
  for (const [index, expert] of experts.entries()) {
    try {
      await fillAndSubmit(expert.page, {
        type,
        alternatives,
        picks: picks[index],
      });
      filled.push(`${expert.username}=true`);
    } catch (error) {
      filled.push(`${expert.username}=false (${String(error).split('\n')[0]})`);
    }
  }
  if (!check(filled.every((f) => f.endsWith('true')), `все оценки отправлены (${type})`, filled.join(' '))) {
    for (const expert of experts) await expert.context.close();
    await owner.context.close();
    return;
  }

  let results = null;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await owner.page.waitForTimeout(1000);
    const probe = await api(`/lobbies/${lobbyId}/results`, { token: owner.token });
    if (probe.status === 200) {
      results = probe.data;
      break;
    }
    if (probe.status !== 409) {
      check(false, `итоги (${type})`, `неожиданный HTTP ${probe.status}: ${JSON.stringify(probe.data)}`);
      break;
    }
  }

  if (!check(results !== null, `итоги опубликованы (${type})`, results ? '' : 'не дождались за 60 с')) {
    for (const expert of experts) await expert.context.close();
    await owner.context.close();
    return;
  }

  const actual = totalsOf(results.totals);
  if (expectedTotals !== undefined) {
    check(
      JSON.stringify(actual) === JSON.stringify(expectedTotals),
      `суммы верны (${type})`,
      `получено ${JSON.stringify(actual)}, ожидалось ${JSON.stringify(expectedTotals)}`,
    );
  }
  check(
    actual.every((value) => Number.isInteger(value)),
    `суммы целые (${type})`,
    JSON.stringify(actual),
  );
  if (type === 'ranking_with_ties') {
    const tieSum = Number(results.tie_correction_sum ?? 0);
    // Ровно один эксперт объявил ничью, и только такая ничья выживает округлением,
    // поэтому ожидаемое значение однозначно: 3³ − 3 = 24.
    check(tieSum === 24, 'поправка на ничью дошла до итога', `tie_correction_sum = ${tieSum}`);
  }

  const order = results.ranking.map((item) => item.index);
  // Порядок сверяем по ПРАВИЛУ, а не по заранее выдуманной перестановке: суммы,
  // перечисленные в порядке результата, должны идти монотонно — по убыванию,
  // если `higher_better`, и по возрастанию, если `lower_better`. Равные суммы
  // допустимы в любом взаимном порядке, поэтому строгие неравенства не требуются.
  const ascending = results.direction === 'lower_better';
  const inOrder = order.every((index, position) => {
    if (position === 0) return true;
    const previous = actual[order[position - 1]];
    const current = actual[index];
    return ascending ? previous <= current : previous >= current;
  });
  const complete = new Set(order).size === actual.length;
  check(
    inOrder && complete,
    `порядок соответствует правилу (${type})`,
    `${JSON.stringify(order)} по суммам ${JSON.stringify(actual)} (${results.direction})`,
  );

  // Сумма сумм — жёсткий инвариант протокола, но он РАЗНЫЙ по типам:
  // у типов с рангами это N·M(M+1)/2, у single_choice — ровно N (один голос на
  // эксперта), у scores такой константы вовсе нет. Применять ранговую формулу к
  // single_choice бессмысленно — там она даёт ложный FAIL.
  if (type === 'ranking' || type === 'ranking_with_ties') {
    const perExpert = (alternatives.length * (alternatives.length + 1)) / 2;
    const expectedSum = perExpert * expertNames.length;
    const actualSum = actual.reduce((a, b) => a + b, 0);
    check(
      actualSum === expectedSum,
      `контрольная сумма рангов (${type})`,
      `${actualSum} против ${expectedSum}`,
    );
  } else if (type === 'single_choice') {
    check(
      actual.reduce((a, b) => a + b, 0) === expertNames.length,
      'каждый эксперт дал ровно один голос (single_choice)',
      `сумма голосов ${actual.reduce((a, b) => a + b, 0)}`,
    );
  }

  // Конфиденциальность: имена экспертов в итогах означают утечку.
  const leaked = JSON.stringify(results).match(new RegExp(expertNames.join('|'), 'g'));
  check(leaked === null, `в итогах нет имён экспертов (${type})`);

  for (const expert of experts) await expert.context.close();
  await owner.context.close();
}

/**
 * Спецификации. Значения подобраны так, чтобы суммы и порядок считались
 * в уме без сверки с сервером — иначе тест подтверждал бы сам себя.
 */
const ALTS = ['Альфа', 'Бета', 'Гамма'];

const SPECS = [
  {
    // Каждый эксперт ставит один и тот же порядок → полное совпадение, W = 1.
    type: 'ranking',
    alternatives: ALTS,
    picks: [
      { order: [0, 1, 2] },
      { order: [0, 1, 2] },
      { order: [0, 1, 2] },
    ],
    // Ранги 1,2,3 у каждого → суммы по столбцам 3, 6, 9.
    expectedTotals: [3, 6, 9],
    // Для ранга меньше — лучше: 1-е место получает наименьшую сумму.
    expectedOrder: [0, 1, 2],
  },
  {
    type: 'scores',
    alternatives: ALTS,
    scoreMin: 1,
    scoreMax: 5,
    // Эксперты ставят разные оценки; суммы считаются поколоночно.
    picks: [
      [1, 2, 3],
      [2, 3, 1],
      [5, 1, 2],
    ],
    // [1+2+5, 2+3+1, 3+1+2]
    expectedTotals: [8, 6, 6],
    // Для оценок больше — лучше: максимум 8 первым.
    expectedOrder: [0, 2, 1],
  },
  {
    type: 'single_choice',
    alternatives: ALTS,
    // Каждый выбирает одну альтернативу: индексы 0, 2, 0 → счёт 2, 0, 1.
    picks: [[0], [2], [0]],
    expectedTotals: [2, 0, 1],
    // Больше голосов — лучше.
    expectedOrder: [0, 2, 1],
  },
  {
    type: 'ranking_with_ties',
    alternatives: ALTS,
    // Порядок одинаковый; третий эксперт склеивает 0 и 1 в ничью.
    // Ничья на местах 1–2 даёт средний ранг 1.5 обоим, но Largest-Remainder
    // разводит их целыми и СОХРАНЯЕТ сумму рангов 1+2+3 = 6, поэтому
    // контрольная сумма та же, что у ranking: 18.
    picks: [
      { order: [0, 1, 2], ties: [] },
      { order: [0, 1, 2], ties: [] },
      // Ничья на ВСЕХ трёх альтернативах, а не на паре. Причина принципиальная:
      // группа размера 2 занимает места 1–2, её средний ранг 1.5 — полуцелый, и
      // Largest-Remainder разводит его на 1 и 2. Ничья РАСТВОРЯЕТСЯ, в переданном
      // векторе ранги перестают совпадать, и T_k = 0 закономерно (см. пример в
      // frontend/src/smpc/tieCorrection.ts). Группа размера 3 даёт средний ранг 2 —
      // целый, поэтому ничья выживает и T_k = 3³ − 3 = 24. Только такой размер и
      // позволяет проверить, что поправка действительно доходит до сервера.
      { order: [0, 1, 2], ties: [[0, 1, 2]] },
    ],
    // эксперты 0 и 1: (1,2,3) + (1,2,3); эксперт 2: (2,2,2)
    expectedTotals: [4, 6, 8],
    expectedOrder: [0, 1, 2],
  },
];

const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: CHROME, headless: true });
try {
  for (const spec of SPECS) {
    try {
      await runType(browser, spec);
    } catch (error) {
      failed += 1;
      console.log(`  FAIL сценарий ${spec.type} упал: ${String(error).split('\n')[0]}`);
    }
  }
} finally {
  await browser.close();
}

console.log(
  `\n${failed === 0 ? 'ВСЕ ТИПЫ РАБОТАЮТ' : `ПРОВАЛЕНО ПРОВЕРОК: ${failed}`}`,
);
process.exit(failed === 0 ? 0 : 1);