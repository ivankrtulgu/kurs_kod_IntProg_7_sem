/**
 * §4.4 — коэффициент конкордации Кендалла W: границы, эталоны, запрет клампинга.
 * Контракт: `docs/architecture.md` §4.4 (строки 292–311) и §4.8 (паритет клиент/сервер).
 *
 * Отдельный файл, а не хвост `ranks.test.ts`: §4.4 — самая объёмная проверка в
 * ядре, и держать её рядом с §4.2/§4.5/§4.6/§4.7 не помещается в 250 строк.
 */
import { describe, expect, it } from 'vitest';

import { integerizeTieRanks, kendallW } from './ranks';
import { tieCorrection } from './tieCorrection';

describe('kendallW — §4.4, границы', () => {
  it('полное согласие N=3, n=3, R=(3,6,9) → W = 1.0', () => {
    // c = 6, S = 18, знаменатель = 9·24 = 216, W = 216/216
    expect(kendallW([3, 6, 9], 3, 0)).toBe(1);
  });

  it('полный цикл N=3, n=3, R=(6,6,6) → W = 0.0', () => {
    expect(kendallW([6, 6, 6], 3, 0)).toBe(0);
  });

  it('N = 1 → W = null (W не определён для одного эксперта)', () => {
    expect(kendallW([1, 2, 3], 1, 0)).toBeNull();
  });

  it('нулевой знаменатель → W = null, исключения нет', () => {
    // n = 3, оба эксперта считают все три альтернативы равными → [2, 2, 2],
    // T_k = 24 у каждого, ΣT = 48; denominator = 4·24 − 2·48 = 0
    const ranks = integerizeTieRanks(3, [[0, 1, 2]]);
    expect(ranks).toEqual([2, 2, 2]);
    expect(tieCorrection(ranks)).toBe(24);
    expect(kendallW(ranks.map((r) => r * 2), 2, tieCorrection(ranks) * 2)).toBeNull();
  });

  it('нечисловая Σ T_k → W = null, а не NaN', () => {
    expect(kendallW([3, 6, 9], 3, Number.NaN)).toBeNull();
    expect(kendallW([3, 6, 9], 3, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe('kendallW — §4.4, эталон с ничьёй', () => {
  it('переданные ничьи, n = 4: оба эксперта [2, 2, 2, 4] → W = 1.0', () => {
    // R = (4, 4, 4, 8), c = 5, S = 1+1+1+9 = 12, ΣT = 48
    // denominator = 4·60 − 2·48 = 144; W = 12·12/144 = 1.0
    const ranks = integerizeTieRanks(4, [[0, 1, 2], [3]]);
    expect(ranks).toEqual([2, 2, 2, 4]);
    const t = tieCorrection(ranks);
    expect(t).toBe(24);
    expect(kendallW(ranks.map((r) => r * 2), 2, t * 2)).toBe(1);
  });

  it('чистый эталон §4.4: N=2, n=3, R=(3,3,6), ΣT=12 → W = 1.0 (серверный kendall_w)', () => {
    // §4.4, проверка 3. Это чистая математика, а не сквозной сценарий: вход
    // `kendall_w` — суммы рангов, ей безразлично, как они получены, поэтому кейс
    // остаётся корректной эталонной проверкой формулы. Через конвейер клиента он
    // недостижим (см. следующий тест), и воспроизводить его не обязательно.
    const denominator = 4 * 24 - 2 * 12; // 72
    expect(kendallW([3, 3, 6], 2, 12)).toBe(72 / denominator);
  });

  /**
   * Тот же эталон, собранный через конвейер клиента, как велит §4.4: полуцелые
   * ранги §4.2 не передаются, поэтому эталонный `R=(3,3,6)` с `ΣT=12`
   * недостижим при `n=3`. Реальный голос — оба эксперта объявили группу
   * `[[0,1],[2]]`, Largest-Remainder растворил её в `final = [2,1,3]`, откуда
   * `R = (4,2,6)`, `c = 4`, `S = 8`, `ΣT = 0`, знаменатель `4·24 = 96`.
   *
   * Прежний тест ждал `W = 1.0` для `R=(3,3,6)` и `ΣT=12` — эти входные данные
   * кодировали именно баг: `T_k = 12` была посчитана по объявленным группам,
   * которые округление растворило, и «полное согласие» получалось враньём, а не
   * точкой отсчёта.
   */
  it('ничьи, растворённые округлением, дают W = 1.0 при ΣT = 0 (n = 3, N = 2)', () => {
    const ranks = integerizeTieRanks(3, [[0, 1], [2]]);
    expect(ranks).toEqual([2, 1, 3]);
    expect(tieCorrection(ranks)).toBe(0);
    expect(kendallW(ranks.map((r) => r * 2), 2, tieCorrection(ranks) * 2)).toBe(1);
  });

  it('эталон, посчитанный вручную для трёх экспертов с одной ничьёй', () => {
    // эксперты: [2,2,2];  (1,2,3);  (1,2,3)
    // R = (2+1+1, 2+2+2, 2+3+3) = (4, 7, 8);  c = 3·4/2 = 6;  S = 4+1+4 = 9
    // ΣT = 24;  denominator = 9·24 − 3·24 = 144;  W = 12·9/144
    expect(kendallW([4, 7, 8], 3, 24)).toBeCloseTo((12 * 9) / 144, 6);
  });
});

describe('kendallW — §4.4, значение НЕ клампится', () => {
  /**
   * BUG 2. Здесь 2.25 получается штатным путём — два эксперта полностью
   * совпали, но Largest-Remainder при растворении ничьей инвертировал ранги в
   * [4, 4, 1, 1] (середины 3.5 и 1.5, обе доли 0.5, `rem = 2` уходит младшим
   * индексам), и знаменатель схлопнулся до 192. Прежний `clampUnit` превращал
   * это в правдоподобную «полную согласованность» 1.0 и прятал расхождение с
   * серверным `kendall_w`, который ограничения не имеет.
   */
  it('достижимое 2.25 остаётся 2.25', () => {
    const ranks = integerizeTieRanks(4, [[2, 3], [0, 1]]);
    expect(ranks).toEqual([4, 4, 1, 1]);
    const t = tieCorrection(ranks);
    expect(t).toBe(12);
    // R = (8, 8, 2, 2), c = 5, S = 9+9+9+9 = 36, denominator = 240 − 48 = 192
    expect(kendallW(ranks.map((r) => r * 2), 2, t * 2)).toBe(2.25);
  });

  it('значение 3 на заведомо невозможных данных не прячется под 1', () => {
    // такие суммы рангов нельзя получить ни от каких экспертов, но функция —
    // чистая математика без валидации: значение обязано быть видно. Прежняя
    // проверка «всегда в [0, 1]» кодировала clamp.
    expect(kendallW([2, 2, 8], 2, 0)).toBe(3);
  });

  it('совпадает с независимой реализацией формулы на псевдослучайных данных', () => {
    let seed = 20260926;
    const rng = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    let compared = 0;
    for (let trial = 0; trial < 500; trial += 1) {
      const n = 3 + Math.floor(rng() * 5);
      const experts = 2 + Math.floor(rng() * 4);
      const totals: number[] = new Array<number>(n).fill(0);
      let tieSum = 0;
      for (let e = 0; e < experts; e += 1) {
        // разбиение на группы, чтобы ничьи случались и Σ T_k тоже менялась
        const groups: number[][] = [];
        let next = 0;
        while (next < n) {
          const size = 1 + Math.floor(rng() * Math.min(3, n - next));
          const group: number[] = [];
          for (let i = 0; i < size; i += 1) group.push(next + i);
          next += size;
          groups.push(group);
        }
        const ranks = integerizeTieRanks(n, groups);
        // §4.3: поправка берётся из передаваемого вектора, а не из групп
        tieSum += tieCorrection(ranks);
        for (let j = 0; j < n; j += 1) totals[j] = (totals[j] ?? 0) + (ranks[j] ?? 0);
      }

      // та же формула, написанная заново, без клампинга
      const centre = (experts * (n + 1)) / 2;
      const deviation = totals.map((total) => total - centre);
      const s = deviation.reduce((acc, d) => acc + d * d, 0);
      const denominator = experts * experts * (n * n * n - n) - experts * tieSum;
      const expected =
        denominator <= 0 ? null : s === 0 ? 0 : Math.round(((12 * s) / denominator) * 1e6) / 1e6;

      expect(kendallW(totals, experts, tieSum)).toBe(expected);
      if (expected !== null) compared += 1;
    }
    expect(compared).toBeGreaterThan(400);
  });
});
