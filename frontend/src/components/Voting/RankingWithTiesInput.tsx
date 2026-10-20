import { useEffect, useMemo, useState } from 'react';

import type { VoteDraft } from '../../types';

interface Slot {
  /** Индексы альтернатив, которые эксперт считает неразличимыми (в UI-порядке). */
  members: number[];
}

/** Уникальный ключ React без индексов: в группе порядок не важен для сравнения. */
function slotKey(members: readonly number[]): string {
  return [...members].sort((a, b) => a - b).join('-');
}

function initialSlots(count: number): Slot[] {
  return Array.from({ length: count }, (_, index) => ({ members: [index] }));
}

/** §4.2: группа размера `size`, занимающая места с `start`, имеет средний ранг. */
function groupRank(start: number, size: number): number {
  return start + (size - 1) / 2;
}

/**
 * §3.3 `ranking_with_ties` — альтернативы «склеиваются» в группы; группа
 * занимает подряд идущие места. Наружу отдаётся `VoteDraft` с полуцелыми
 * рангами **по индексу альтернативы**.
 *
 * Склейка — перетаскиванием чипа на другую строку; группа может быть любого
 * размера, вплоть до всех альтернатив одной строкой. Клик — резервный путь
 * для тач-устройств, где HTML5-перетаскивание недоступно.
 *
 * `T_k` (§4.3) отсюда не отдаётся намеренно: поправка считается по итоговым
 * целым рангам, а они появляются только при запечатывании голоса в `VoteShell`
 * после Largest-Remainder (§4.5). Именно в `VoteShell` она и считается — по
 * тому же вектору, который уходит в разбиение на доли.
 */
export function RankingWithTiesInput({
  alternatives,
  onChange,
}: {
  alternatives: string[];
  onChange: (draft: VoteDraft) => void;
}): JSX.Element {
  const [slots, setSlots] = useState<Slot[]>(() => initialSlots(alternatives.length));
  const [selected, setSelected] = useState<number | null>(null);
  /** Чип в полёте: его индекс и строка, из которой он вытянут. */
  const [dragChip, setDragChip] = useState<{ member: number; fromKey: string } | null>(null);
  /** Строка в полёте (перестановка мест за «хвост», а не за чип). */
  const [dragRow, setDragRow] = useState<string | null>(null);
  /** Строка-цель под курсором — для рамки подсветки. */
  const [overKey, setOverKey] = useState<string | null>(null);

  const draft = useMemo<VoteDraft>(() => {
    const values = new Array(alternatives.length).fill(0);
    // Начало группы — накопленное число мест, а не номер строки: группа из трёх
    // занимает места 1–3, и следующая строка начинается с места 4. Отсчёт от
    // номера строки давал ей место 2 — ранг переставал быть перестановкой,
    // контрольная сумма рангов ломалась, а ошибка не видна, пока ничья стоит
    // последней строкой (ровно так её и проверял e2e).
    let placed = 0;
    for (const slot of slots) {
      const rank = groupRank(placed + 1, slot.members.length);
      for (const member of slot.members) values[member] = rank;
      placed += slot.members.length;
    }
    // Готовность — это «все альтернативы получили место», а не «столько же
    // строк, сколько альтернатив». Прежняя проверка сравнивала длины списков и
    // поэтому объявляла голосование незавершённым, когда эксперт склеил ВСЕ
    // альтернативы в одну группу: строк становилось 1, а альтернатив 3, кнопка
    // отправки не активировалась никогда, и такой голос было невозможно сдать.
    // Наблюдалось в браузере на `ranking_with_ties`.
    return {
      values,
      complete: placed === alternatives.length && slots.every((slot) => slot.members.length > 0),
    };
  }, [slots, alternatives.length]);

  useEffect(() => {
    onChange(draft);
  }, [draft, onChange]);

  /** Перетащить чип в другую строку: группа-приёмник растёт без ограничений. */
  function mergeChip(fromKey: string, member: number, toKey: string): void {
    if (fromKey === toKey) return;
    setSlots((previous) => {
      const from = previous.findIndex((slot) => slotKey(slot.members) === fromKey);
      const to = previous.findIndex((slot) => slotKey(slot.members) === toKey);
      if (from === -1 || to === -1) return previous;
      const source = previous[from];
      if (source === undefined || !source.members.includes(member)) return previous;
      const target = previous[to];
      if (target === undefined || target.members.includes(member)) return previous;
      const next = previous.slice();
      next[from] = { members: source.members.filter((m) => m !== member) };
      next[to] = { members: [...target.members, member].sort((a, b) => a - b) };
      // Слот, из которого ушла ЕДИНСТВЕННАЯ альтернатива, удаляем целиком.
      // Иначе в списке остаётся строка без единой альтернативы, но с номером
      // места: `groupRank(position + 1, 0)` даёт полуцелое вида 0.5, и этот
      // фиктивный слот попадает в вектор рангов. Наблюдалось в браузере: после
      // склейки двух чипов список показывал пустое место «0.5», а `complete`
      // при этом оставался истинным (длина списка не изменилась), то есть
      // испорченный вектор уходил на сервер как обычный. Обратное действие
      // `splitGroup` слоты удаляет корректно — здесь была асимметрия.
      return next[from]?.members.length === 0
        ? next.filter((_, position) => position !== from)
        : next;
    });
  }

  /** Резервный путь для тач-устройств: первый клик выбирает, второй склеивает. */
  function handleChipClick(member: number): void {
    const key = slots.find((slot) => slot.members.includes(member));
    if (selected === null) {
      setSelected(member);
      return;
    }
    if (selected === member) {
      setSelected(null);
      return;
    }
    const source = slots.find((slot) => slot.members.includes(selected));
    if (source === undefined || key === undefined) {
      setSelected(null);
      return;
    }
    mergeChip(slotKey(source.members), selected, slotKey(key.members));
    setSelected(null);
  }

  /** Разорвать группу: каждая альтернатива занимает своё место. */
  function splitGroup(member: number): void {
    setSlots((previous) =>
      previous.flatMap((slot) =>
        slot.members.includes(member) ? slot.members.map((m) => ({ members: [m] })) : [slot],
      ),
    );
  }

  function moveSlot(sourceKey: string, targetKey: string): void {
    if (sourceKey === targetKey) return;
    setSlots((previous) => {
      const from = previous.findIndex((slot) => slotKey(slot.members) === sourceKey);
      const to = previous.findIndex((slot) => slotKey(slot.members) === targetKey);
      if (from === -1 || to === -1) return previous;
      const next = previous.slice();
      const [moved] = next.splice(from, 1);
      if (moved === undefined) return previous;
      next.splice(to, 0, moved);
      return next;
    });
  }

  function moveByKeyboard(position: number, delta: number): void {
    const target = position + delta;
    const source = slots[position];
    const destination = slots[target];
    if (target < 0 || target >= slots.length) return;
    if (source === undefined || destination === undefined) return;
    moveSlot(slotKey(source.members), slotKey(destination.members));
  }

  function clearDrag(): void {
    setDragChip(null);
    setDragRow(null);
    setOverKey(null);
  }

  function handleRowDrop(key: string): void {
    if (dragChip !== null) mergeChip(dragChip.fromKey, dragChip.member, key);
    else if (dragRow !== null) moveSlot(dragRow, key);
    clearDrag();
  }

  // Номера первых мест строк — по накопленному числу альтернатив, чтобы подпись
  // совпадала с рангами, которые уходят в голос (та же ошибка, что и в `draft`).
  const placeStarts: number[] = [];
  let cursor = 0;
  for (const slot of slots) {
    placeStarts.push(cursor + 1);
    cursor += slot.members.length;
  }

  return (
    <div className="stack">
      <p className="hint">
        Перетащите альтернативу на другую строку, чтобы считать их неразличимыми; в одну строку
        можно собрать сколько угодно альтернатив. Группа занимает подряд идущие места, ранг группы —
        средний (например, пара на местах 2–3 получает 2.5). Разорвать — кнопкой «⤫», переставить
        строку — потянув её за край или стрелками.
      </p>

      <ol className="stack stack--tight" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {slots.map((slot, position) => {
          const key = slotKey(slot.members);
          const rank = groupRank(placeStarts[position] ?? 1, slot.members.length);
          const isTied = slot.members.length > 1;
          const isDragging = dragRow === key || dragChip?.fromKey === key;
          const isOver = overKey === key && !isDragging;
          return (
            <li
              key={key}
              className={`tie-row${isTied ? ' tie-row--tied' : ''}${isDragging ? ' is-dragging' : ''}${isOver ? ' is-over' : ''}`}
              draggable
              onDragStart={() => setDragRow(key)}
              onDragEnd={clearDrag}
              onDragOver={(event) => {
                event.preventDefault();
                setOverKey(key);
              }}
              onDrop={() => handleRowDrop(key)}
            >
              <span className="tie-row__place num" aria-label={`Место ${rank.toFixed(1)}`}>
                {rank.toFixed(1)}
              </span>

              <div className="tie-row__body">
                {slot.members.map((member) => (
                  <button
                    key={member}
                    type="button"
                    className={`chip${selected === member ? ' chip--on' : ''}`}
                    aria-pressed={selected === member}
                    draggable
                    onDragStart={(event) => {
                      event.stopPropagation();
                      setDragRow(null);
                      setDragChip({ member, fromKey: key });
                    }}
                    onDragEnd={clearDrag}
                    onClick={() => handleChipClick(member)}
                  >
                    <span className="chip__num">{member + 1}</span>
                    {alternatives[member] ?? '—'}
                  </button>
                ))}
              </div>

              <div className="tie-row__tools">
                {isTied ? <span className="tie__mark">ничья</span> : null}
                {isTied ? (
                  <button
                    type="button"
                    className="btn btn--ghost btn--sm"
                    onClick={() => splitGroup(slot.members[0] ?? 0)}
                    title="Разделить группу на отдельные места"
                    aria-label="Разделить группу на отдельные места"
                  >
                    ⤫
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn--icon"
                  aria-label="Поднять выше"
                  disabled={position === 0}
                  onClick={() => moveByKeyboard(position, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="btn btn--icon"
                  aria-label="Опустить ниже"
                  disabled={position === slots.length - 1}
                  onClick={() => moveByKeyboard(position, 1)}
                >
                  ↓
                </button>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
