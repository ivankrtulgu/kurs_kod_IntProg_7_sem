import { useEffect, useMemo, useState } from 'react';

import type { VoteDraft } from '../../types';

/**
 * §3.3 `single_choice` — один голос на эксперта: выбранной альтернативе
 * уходит 1, всем остальным 0. Вектор всё равно длины n, чтобы схема
 * разбиения секрета была единой для всех типов голосования.
 */
export function SingleChoiceInput({
  alternatives,
  onChange,
}: {
  alternatives: string[];
  onChange: (draft: VoteDraft) => void;
}): JSX.Element {
  const [picked, setPicked] = useState<number | null>(null);

  const draft = useMemo<VoteDraft>(() => {
    const values = alternatives.map((_, index) => (index === picked ? 1 : 0));
    return { values, complete: picked !== null };
  }, [picked, alternatives]);

  useEffect(() => {
    onChange(draft);
  }, [draft, onChange]);

  return (
    <div className="stack">
      <p className="hint">
        Выберите одну альтернативу. На сервер уйдут доли от разбиения вектора, где у выбранной
        альтернативы стоит 1, а у остальных — 0.
      </p>

      <div className="choice" role="radiogroup" aria-label="Выбор альтернативы">
        {alternatives.map((name, index) => (
          <label className="choice__item" key={`${index}-${name}`}>
            <input
              type="radio"
              name="single-choice"
              value={index}
              checked={picked === index}
              onChange={() => setPicked(index)}
            />
            <span className="choice__mark" aria-hidden="true" />
            <span className="choice__name">{name}</span>
            <span className="choice__code mono">{String(index).padStart(2, '0')}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
