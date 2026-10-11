/**
 * §4.3 — поправка на неразличимые альтернативы `T_k`.
 * Эталоны и границы — `docs/architecture.md` §4.3, §4.5, D1.
 */
import { describe, expect, it } from 'vitest';

import {
  exactRanksByAlternative,
  integerizeTieRanks,
  largestRemainderIntegerize,
  type TieGroups,
} from './ranks';
import { SmpcError, splitSecret, splitSecretVector, assertSharesPayload } from './splitSecret';
import { tieCorrection, tieGroupSizes } from './tieCorrection';
import { declaredGroupsCorrection, setPartitions, randomPartitions } from './testData';

describe('tieGroupSizes — §4.3, группировка по равному рангу', () => {
  it('альтернативы с одинаковым рангом схлопываются в один размер, порядок — по рангу', () => {
    expect(tieGroupSizes([1, 2, 3])).toEqual([1, 1, 1]);
    expect(tieGroupSizes([2, 1, 1, 3])).toEqual([2, 1, 1]);
    expect(tieGroupSizes([3, 3, 1, 1])).toEqual([2, 2]);
    expect(tieGroupSizes([2, 2, 2])).toEqual([3]);
    expect(tieGroupSizes([4, 3, 2, 1])).toEqual([1, 1, 1, 1]);
  });
});

describe('tieCorrection — §4.3', () => {
  it('T_k = Σ (t³ − t) по группам равных рангов переданного вектора', () => {
    expect(tieCorrection([1, 2, 3])).toBe(0);
    expect(tieCorrection([1, 1, 2])).toBe(2 ** 3 - 2);
    expect(tieCorrection([2, 2, 2])).toBe(3 ** 3 - 3);
    expect(tieCorrection([1, 1, 2, 2])).toBe(6 + 6);
    expect(tieCorrection([3, 3, 3, 3])).toBe(4 ** 3 - 4);
    expect(tieCorrection([1, 1, 2, 3, 3])).toBe(6 + 6);
  });

  /**
   * РЕГРЕССИЯ (основной баг): ничья объявлена, но Largest-Remainder её растворил,
   * поэтому в передаваемом векторе равных рангов нет и поправка равна нулю.
   *
   * Старый код считал `T_k` по объявленным группам и возвращал `2³ − 2 = 6`:
   * знаменатель W занижался на `N·6`, и коэффициент согласованности у всех
   * участников сессии оказывался заниженным.
   */
  it('РЕГРЕССИЯ: растворившаяся при округлении ничья даёт T_k = 0, а не 6', () => {
    // группы [[0, 1], [2]] → r̄ = [1.5, 1.5, 3]
    // base = [1, 1, 3], сумма 5, цель 6, rem = 1; две доли 0.5 решает индекс
    const transmitted = integerizeTieRanks(3, [[0, 1], [2]]);
    expect(transmitted).toEqual([2, 1, 3]);
    expect(tieGroupSizes(transmitted)).toEqual([1, 1, 1]);
    expect(tieCorrection(transmitted)).toBe(0);
    // величина, которую возвращал прежний код по объявленным группам
    expect(declaredGroupsCorrection([[0, 1], [2]])).toBe(6);
  });

  it('то же для двух альтернатив из §4.4: [[0, 1]] при n = 2 → [2, 1], T_k = 0', () => {
    // §4.4 разбирает случай «оба эксперта считают (1.5, 1.5, 3)», но передать
    // полуцелое нельзя: в доли уходит [2, 1, 3] с T_k = 0, и W = 1.0 получается
    // за счёт R = (4, 2, 6) и знаменателя 96, а не за счёт ΣT = 12.
    expect(integerizeTieRanks(2, [[0, 1]])).toEqual([2, 1]);
    expect(tieCorrection(integerizeTieRanks(2, [[0, 1]]))).toBe(0);
  });

  /**
   * Обратное направление: округление может **создать** ничью у альтернатив,
   * которые эксперт объявил различными. Тогда по объявленным группам поправка
   * была бы нулевой, а передаваемый вектор содержит настоящую группу.
   */
  it('округление, сливающее разные ранги в равные, даёт ненулевую T_k', () => {
    // точные ранги [1.5, 2, 2.5, 4] попарно различны → «ничья» не объявлена
    // base = [1, 2, 2, 4], сумма 9, цель 10, rem = 1; доли 0.5 решает индекс,
    // поэтому +1 уходит альтернативе 0 и три разных ранга сливаются в ранг 2
    const transmitted = largestRemainderIntegerize([1.5, 2, 2.5, 4]);
    expect(transmitted).toEqual([2, 2, 2, 4]);
    expect(tieCorrection(transmitted)).toBe(3 ** 3 - 3);
    expect(tieGroupSizes(transmitted)).toEqual([3, 1]);
  });

  it('строгое ранжирование без ничьих даёт T_k = 0', () => {
    expect(tieCorrection([1, 2, 3, 4, 5])).toBe(0);
    expect(tieCorrection(integerizeTieRanks(5, [[0], [1], [2], [3], [4]]))).toBe(0);
    expect(tieCorrection(integerizeTieRanks(3, [[2], [1], [0]]))).toBe(0);
  });

  it('целая группа неразличимых даёт t³ − t: [[0, 1, 2]] при n = 3 → [2, 2, 2] → 24', () => {
    // r̄ = 2 у всех троих — округлять нечего, ничья настоящая
    const transmitted = integerizeTieRanks(3, [[0, 1, 2]]);
    expect(transmitted).toEqual([2, 2, 2]);
    expect(tieCorrection(transmitted)).toBe(3 ** 3 - 3);
  });

  it('всегда неотрицателен на полном переборе разбиений n = 2..8 и на псевдослучайных n = 9..20', () => {
    for (let n = 2; n <= 8; n += 1) {
      for (const groups of setPartitions(n)) {
        expect(tieCorrection(integerizeTieRanks(n, groups))).toBeGreaterThanOrEqual(0);
      }
    }
    for (let n = 9; n <= 20; n += 1) {
      for (const groups of randomPartitions(n, 200)) {
        expect(tieCorrection(integerizeTieRanks(n, groups))).toBeGreaterThanOrEqual(0);
      }
    }
  });

  /**
   * Инвариант направления: округление §4.5 умеет только разбивать ничьи, но не
   * создавать их. Действительно, середины двух соседних групп отличаются на
   * `(t₁ + t₂)/2 ≥ 1`, поэтому увеличенная на 1 полуцелая середина не может
   * совпасть с целым рангом соседа. Значит `T_k` из переданного вектора не
   * больше `T_k` по объявленным группам — и никогда не завышает знаменатель W.
   */
  it('T_k из переданного вектора не больше T_k по объявленным группам', () => {
    for (let n = 2; n <= 8; n += 1) {
      for (const groups of setPartitions(n)) {
        const fromVector = tieCorrection(integerizeTieRanks(n, groups));
        const fromDeclared = declaredGroupsCorrection(groups);
        expect(fromVector).toBeLessThanOrEqual(fromDeclared);
      }
    }
  });

  it('отказывается считать по предокруглённому вектору полуцелых рангов', () => {
    expect(() => tieCorrection([1.5, 1.5, 3])).toThrow(SmpcError);
    expect(() => tieCorrection([0, 2])).toThrow(SmpcError);
    expect(() => tieGroupSizes([1, Number.NaN])).toThrow(SmpcError);
  });
});

describe('t_shares — согласованность с передаваемыми рангами (D1)', () => {
  it('сумма долей t_shares равна T_k из того же вектора, который ушёл в доли оценок', () => {
    const k = 4;
    const groups: TieGroups = [[0, 1], [2, 3], [4, 5], [6]];
    const transmitted = integerizeTieRanks(7, groups);
    expect(transmitted).toEqual([2, 2, 4, 3, 5, 5, 7]);

    const shares = splitSecretVector(transmitted, k);
    const tShares = splitSecret(tieCorrection(transmitted), k);

    expect(() => assertSharesPayload(shares, tShares, 7, k)).not.toThrow();
    expect(tShares).toHaveLength(k);
    expect(tShares.reduce((acc, v) => acc + v, 0)).toBe(tieCorrection(transmitted));
    // именно здесь старый код отправлял бы 18 вместо 12
    expect(tieCorrection(transmitted)).toBeLessThan(declaredGroupsCorrection(groups));
  });

  /**
   * Канонический пример §4.3 для n ≥ 4: переданные ничьи **существуют**, их нельзя
   * обнулять «заранее». Две группы по две → `exact = [1.5, 1.5, 3.5, 3.5]`,
   * `Σ base = 8`, `target = 10`, `rem = 2` → `+1` получают оба индекса первой
   * группы → `final = [2, 2, 3, 3]`, ничья сохранена, `T = 6 + 6 = 12`.
   */
  it('переданная ничья сохраняется: [[0,1],[2,3]] при n = 4 → [2,2,3,3] → T = 12', () => {
    const groups: TieGroups = [[0, 1], [2, 3]];
    expect(exactRanksByAlternative(4, groups)).toEqual([1.5, 1.5, 3.5, 3.5]);
    const transmitted = integerizeTieRanks(4, groups);
    expect(transmitted).toEqual([2, 2, 3, 3]);
    expect(tieGroupSizes(transmitted)).toEqual([2, 2]);
    expect(tieCorrection(transmitted)).toBe(12);
    expect(tieCorrection(transmitted)).toBe(declaredGroupsCorrection(groups));
  });

  it('t_shares не отправляется, когда поправки нет (T_k = 0)', () => {
    // четыре альтернативы в одной группе → r̄ = 2.5, base = [2,2,2,2] (8),
    // target = 10, rem = 2 → +1 уходят двум младшим индексам → [3,3,2,2].
    // Ничьи размера 4 в передаваемом векторе не возникает, поэтому T = 6 + 6 = 12,
    // а не 4³ − 4 = 60: поправка считается по фактическим равным рангам.
    const transmitted = integerizeTieRanks(4, [[0, 1, 2, 3]]);
    expect(transmitted).toEqual([3, 3, 2, 2]);
    expect(tieGroupSizes(transmitted)).toEqual([2, 2]);
    expect(tieCorrection(transmitted)).toBe(12);
    // формально T_k > 0, поэтому доли нужны; при T_k = 0 ветка `undefined`
    // проверяется на строгом ранжировании
    const strict = integerizeTieRanks(4, [[0], [1], [2], [3]]);
    expect(tieCorrection(strict)).toBe(0);
    expect(() => assertSharesPayload(splitSecretVector(strict, 3), undefined, 4, 3)).not.toThrow();
  });
});
