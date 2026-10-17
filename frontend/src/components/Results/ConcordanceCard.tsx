import { asPercent, formatNullable } from '../../utils/format';

/**
 * §4.4 W ∈ [0, 1] — коэффициент конкордации Кендалла: насколько расставленные
 * экспертами порядки совпадают между собой.
 * 0 — согласия нет, 1 — все поставили один и тот же порядок.
 */
function concordanceMeaning(w: number | null): string {
  if (w === null) return 'не определён для этих данных';
  if (w >= 0.8) return 'высокая согласованность';
  if (w >= 0.5) return 'умеренная согласованность';
  if (w >= 0.2) return 'слабая согласованность';
  return 'ранжирования почти не совпадают';
}

export function ConcordanceCard({ w }: { w: number | null }): JSX.Element {
  return (
    <div className="card card--sunk stack stack--tight">
      <span className="caps">согласованность экспертов, W</span>

      <span className="concordance__value num">{formatNullable(w, 3)}</span>

      <div
        className="concordance"
        role="img"
        aria-label={`Согласованность экспертов: ${formatNullable(w, 3)} из 1`}
      >
        <div className="meter">
          <div className="meter__fill" style={{ width: asPercent(w ?? 0) }} />
        </div>
        <div className="concordance__ends">
          <span>0 — нет совпадения</span>
          <span>полное совпадение — 1</span>
        </div>
      </div>

      <p className="hint">{concordanceMeaning(w)}</p>

      {w === null ? (
        <p className="hint">
          W не определён: нужны минимум два эксперта и хотя бы одно различие между
          альтернативами.
        </p>
      ) : null}
    </div>
  );
}
