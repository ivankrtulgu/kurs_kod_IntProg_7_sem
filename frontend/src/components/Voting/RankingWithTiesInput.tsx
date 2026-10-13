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
  const [dragging, setDragging] = useState<string | null>(null);

const draft = useMemo<VoteDraft>(() => {
    const values = new Array(alternatives.length).fill(0);
    slots.forEach((slot, position) => {
      const rank = groupRank(position + 1, slot.members.length);
      for (const member of slot.members) values[member] = rank;
    });
    // Готовность — это «все альтернативы получили место», а не «столько же
    // строк, сколько альтернатив». Прежняя проверка сравнивала длины списков и
    // поэтому объявляла голосование незавершённым, когда эксперт склеил ВСЕ
    // альтернативы в одну группу: строк становилось 1, а альтернатив 3, кнопка
    // отправки не активировалась никогда, и такой голос было невозможно сдать.
    // Наблюдалось в браузере на `ranking_with_ties`.
    const placed = slots.reduce((sum, slot) => sum + slot.members.length, 0);
    return {
      values,
      complete: placed === alternatives.length && slots.every((slot) => slot.members.length > 0),
    };
  }, [slots, alternatives.length]);

  useEffect(() => {
    onChange(draft);
  }, [draft, onChange]);

  /** Первый клик выбирает альтернативу, второй — склеивает её с выбранной. */
  function handleChipClick(index: number): void {
    if (selected === null || selected === index) {
      setSelected(selected === index ? null : index);
      return;
    }
    const moving = selected;
    setSlots((previous) => {
      const from = previous.findIndex((slot) => slot.members.includes(moving));
      const to = previous.findIndex((slot) => slot.members.includes(index));
      if (from === -1 || to === -1 || from === to) return previous;
      const next = previous.slice();
      next[from] = { members: (next[from]?.members ?? []).filter((m) => m !== moving) };
      next[to] = { members: [...(next[to]?.members ?? []), moving] };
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
    setSelected(null);
  }

  /** Разорвать группу: каждая альтернатива занимает своё место. */
  function splitGroup(index: number): void {
    setSlots((previous) =>
      previous.flatMap((slot) =>
        slot.members.includes(index) ? slot.members.map((member) => ({ members: [member] })) : [slot],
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

  function moveByKeyboard(index: number, delta: number): void {
    const target = index + delta;
    const source = slots[index];
    const destination = slots[target];
    if (target < 0 || target >= slots.length) return;
    if (source === undefined || destination === undefined) return;
    moveSlot(slotKey(source.members), slotKey(destination.members));
  }

  return (
    <div className="stack">
      <p className="hint">
        Нажмите на альтернативу, затем на вторую, чтобы считать их неразличимыми. Пару можно
        разорвать кнопкой «⤫». Группу можно перетащить целиком — она занимает подряд идущие места,
        ранг группы считается как средний.
      </p>

      <ol className="stack stack--tight" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {slots.map((slot, position) => {
          const key = slotKey(slot.members);
          const rank = groupRank(position + 1, slot.members.length);
          const isTied = slot.members.length > 1;
          return (
            <li
              key={key}
              className={`tie-slot${isTied ? ' tie-slot--tied' : ''}${dragging === key ? ' is-dragging' : ''}`}
              draggable
              onDragStart={() => setDragging(key)}
              onDragEnd={() => setDragging(null)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={() => {
                if (dragging !== null) moveSlot(dragging, key);
                setDragging(null);
              }}
            >
              <span className="tie-slot__place num">{rank.toFixed(1)}</span>

              <div className="tie-slot__body">
                {slot.members.map((member) => (
                  <button
                    key={member}
                    type="button"
                    className={`chip${selected === member ? ' chip--on' : ''}`}
                    aria-pressed={selected === member}
                    onClick={() => handleChipClick(member)}
                  >
                    <span className="edit-row__index">{member + 1}</span>
                    {alternatives[member] ?? '—'}
                  </button>
                ))}
              </div>

              <div className="btn-row" style={{ flexWrap: 'nowrap' }}>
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
