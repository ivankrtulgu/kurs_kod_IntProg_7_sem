/**
 * `sealOnce` — единое запечатывание на слот.
 *
 * Это не оптимизация, а условие корректности: повторная отправка обязана уйти тем
 * же разбиением секрета. Если экран голосования и фоновый дозавершитель запечатают
 * одну лобби по отдельности, `A_k` сложится из долей разных разбиений и даст
 * неверный итог молча. Тесты держат именно это: завод вызывается один раз, а его
 * результат — один и тот же объект для всех вызывающих.
 *
 * IndexedDB здесь не нужна: `sessionUserId` не выставлен, поэтому `recordKey`
 * возвращает `null` и весь модуль работает только с памятью.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  parseRecordKey,
  setSessionUserId,
  useExpertSession,
  type SealedVote,
} from './expertSession';

function fakeVote(tag: number): SealedVote {
  return {
    mySlot: 0,
    maskedValues: [tag],
    maskedTie: null,
    maskedRanks: null,
    alternatives: 1,
  };
}

describe('sealOnce — единое запечатывание на слот', () => {
  beforeEach(() => {
    setSessionUserId(null);
    useExpertSession.getState().clearAll();
  });

  it('параллельные вызовы получают тот же голос, завод выполняется один раз', async () => {
    const factory = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return fakeVote(7);
    });
    const store = useExpertSession.getState();
    const [first, second] = await Promise.all([
      store.sealOnce(1, factory),
      store.sealOnce(1, factory),
    ]);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
    expect(first.maskedValues).toEqual([7]);
  });

  it('повторный вызов после успеха не запускает завод снова', async () => {
    const factory = vi.fn(async () => fakeVote(3));
    const store = useExpertSession.getState();
    const first = await store.sealOnce(2, factory);
    const second = await store.sealOnce(2, factory);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('разные лобби запечатываются независимо', async () => {
    const store = useExpertSession.getState();
    const a = await store.sealOnce(10, async () => fakeVote(1));
    const b = await store.sealOnce(11, async () => fakeVote(2));
    expect(a.maskedValues).toEqual([1]);
    expect(b.maskedValues).toEqual([2]);
  });

  it('после сброса памяти запечатывание выполняется заново', async () => {
    const store = useExpertSession.getState();
    await store.sealOnce(5, async () => fakeVote(1));
    store.clearAll();
    const again = await store.sealOnce(5, async () => fakeVote(9));
    expect(again.maskedValues).toEqual([9]);
  });
});

/**
 * `parseRecordKey` — разбор ключа `<userId>:<lobbyId>`.
 *
 * Фоновый дозавершитель перебирает ВСЕ ключи хранилища, включая, возможно,
 * оставленные чужим кодом на том же origin. Одна битая запись обязана тихо
 * пропускаться, а не ронять проход. Отдельная ловушка — `Number('') === 0`:
 * ключ `5:` притворился бы лобби с идентификатором ноль.
 */
describe('parseRecordKey', () => {
  it('разбирает корректный ключ на обе половины', () => {
    expect(parseRecordKey('7:100')).toEqual({ userId: 7, lobbyId: 100 });
    expect(parseRecordKey('0:0')).toEqual({ userId: 0, lobbyId: 0 });
  });

  it('отвергает ключи без разделителя или с пустой половиной', () => {
    expect(parseRecordKey('abc')).toBeNull();
    expect(parseRecordKey('')).toBeNull();
    expect(parseRecordKey(':5')).toBeNull();
    expect(parseRecordKey('5:')).toBeNull();
  });

  it('отвергает нечисловые, отрицательные и дробные половины', () => {
    expect(parseRecordKey('x:5')).toBeNull();
    expect(parseRecordKey('5:y')).toBeNull();
    expect(parseRecordKey('-1:5')).toBeNull();
    expect(parseRecordKey('5:1.5')).toBeNull();
    expect(parseRecordKey('7::5')).toBeNull();
  });
});
