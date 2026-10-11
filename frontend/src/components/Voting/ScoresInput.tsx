import { useEffect, useMemo, useState } from 'react';

import type { VoteDraft } from '../../types';

/**
 * §3.3 `scores` — целая оценка в сурвербённом владельцем диапазоне
 * `[score_min, score_max]`. Больше — лучше, поэтому «средний» балл не имеет
 * смысла: ползунок идёт слева направо по возрастанию.
 */
export function ScoresInput({
  alternatives,
  min,
  max,
  onChange,
}: {
  alternatives: string[];
  min: number;
  max: number;
  onChange: (draft: VoteDraft) => void;
}): JSX.Element {
  const [values, setValues] = useState<number[]>(() =>
    alternatives.map(() => min),
  );

  const span = max - min;
  const complete = useMemo(
    () => values.length === alternatives.length && values.every((v) => Number.isInteger(v) && v >= min && v <= max),
    [values, alternatives.length, min, max],
  );

  useEffect(() => {
    onChange({ values, complete });
  }, [values, complete, onChange]);

  function patch(index: number, value: number): void {
    if (!Number.isInteger(value) || value < min || value > max) return;
    setValues((previous) => previous.map((item, i) => (i === index ? value : item)));
  }

  return (
    <div className="stack">
      <p className="hint">
        Поставьте оценку каждой альтернативе в диапазоне <span className="mono">{min}…{max}</span>.
        Больше — лучше. Оценки складываются напрямую, без округления.
      </p>

      <ul className="stack stack--tight" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
        {alternatives.map((name, index) => {
          const value = values[index] ?? min;
          const ratio = span <= 0 ? 0 : (value - min) / span;
          return (
            <li key={`${index}-${name}`} className="score-row">
              <div className="score-row__head">
                <span style={{ wordBreak: 'break-word' }}>{name}</span>
                <input
                  className="input input--num score-row__num"
                  type="number"
                  min={min}
                  max={max}
                  step={1}
                  value={value}
                  aria-label={`Оценка для «${name}»`}
                  onChange={(event) => patch(index, Number(event.target.value))}
                />
              </div>
              <input
                className="score-row__range"
                type="range"
                min={min}
                max={max}
                step={1}
                value={value}
                aria-label={`Ползунок оценки для «${name}»`}
                onChange={(event) => patch(index, Number(event.target.value))}
                style={{ ['--ratio' as string]: `${Math.round(ratio * 100)}%` }}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
