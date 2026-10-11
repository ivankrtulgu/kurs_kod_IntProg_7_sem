import { useEffect, useMemo, useState } from 'react';

import type { VoteDraft } from '../../types';

interface Row {
  index: number;
}

/**
 * §3.3 `ranking` — строгое ранжирование: каждой альтернативе присваивается
 * собственный ранг 1…n. Порядок строк = порядок мест, ранг = позиция.
 *
 * DnD — только нативный HTML5 (запрещено тянуть библиотеку), плюс кнопки
 * вверх/вниз: перетаскивание недоступно с клавиатуры и с тач-устройств.
 */
export function RankingInput({
  alternatives,
  onChange,
}: {
  alternatives: string[];
  onChange: (draft: VoteDraft) => void;
}): JSX.Element {
  const [order, setOrder] = useState<Row[]>(() =>
    alternatives.map((_, index) => ({ index })),
  );
  const [dragging, setDragging] = useState<number | null>(null);

  const draft = useMemo<VoteDraft>(() => {
    // Ранг адресуется индексом АЛЬТЕРНАТИВЫ, а не её позицией в текущем
    // порядке строк. `Row.index` существует именно ради этого. Если писать
    // `values[position]`, перестановка строк даёт тождественную карту и любой
    // голос превращается в 1…n — тихо и без ошибки в консоли.
    const values: number[] = new Array<number>(order.length).fill(0);
    order.forEach((row, position) => {
      values[row.index] = position + 1;
    });
    return {
      values,
      complete: order.length === alternatives.length,
    };
  }, [order, alternatives.length]);

  useEffect(() => {
    onChange(draft);
  }, [draft, onChange]);

  function move(from: number, to: number): void {
    if (to < 0 || to >= order.length || from === to) return;
    setOrder((previous) => {
      const next = previous.slice();
      const [moved] = next.splice(from, 1);
      if (moved === undefined) return previous;
      next.splice(to, 0, moved);
      return next;
    });
  }

  return (
    <div className="stack">
      <p className="hint">
        Расставьте альтернативы от лучшей к худшей: перетащите строку или воспользуйтесь
        стрелками. Место 1 — лучшая альтернатива, ранг 1 уходит в разбиение на доли.
      </p>

      <ol className="stack stack--tight" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {order.map((row, position) => (
          <li
            key={row.index}
            className={`edit-row edit-row--drag${dragging === row.index ? ' is-dragging' : ''}`}
            draggable
            onDragStart={() => setDragging(row.index)}
            onDragEnd={() => setDragging(null)}
            onDragOver={(event) => event.preventDefault()}
            onDrop={() => {
              if (dragging !== null) {
                const from = order.findIndex((item) => item.index === dragging);
                move(from, position);
              }
              setDragging(null);
            }}
          >
            <span className="edit-row__index" aria-hidden="true">
              ⠿
            </span>
            <span className="edit-row__index">{position + 1}</span>
            <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>
              {alternatives[row.index] ?? '—'}
            </span>
            <span className="btn-row" style={{ flexWrap: 'nowrap' }}>
              <button
                type="button"
                className="btn btn--icon"
                aria-label={`Поднять «${alternatives[row.index] ?? ''}» выше`}
                disabled={position === 0}
                onClick={() => move(position, position - 1)}
              >
                ↑
              </button>
              <button
                type="button"
                className="btn btn--icon"
                aria-label={`Опустить «${alternatives[row.index] ?? ''}» ниже`}
                disabled={position === order.length - 1}
                onClick={() => move(position, position + 1)}
              >
                ↓
              </button>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
