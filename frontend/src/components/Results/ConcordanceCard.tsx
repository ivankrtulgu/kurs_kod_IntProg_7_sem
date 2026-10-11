import { asPercent, formatNullable } from '../../utils/format';

/**
 * §4.4 W ∈ [0, 1]. Шкала читается как «насколько группа согласована»:
 * 0 — согласия нет, 1 — ранжирование полностью совпало у всех экспертов.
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
      <span className="caps">коэффициент конкордации</span>

      <div className="concordance">
        <span className="concordance__value num">{formatNullable(w, 3)}</span>
        <span className="concordance__scale num">0 … 1</span>
      </div>

      <div className="meter" role="img" aria-label={`W = ${formatNullable(w, 3)}`}>
        <div className="meter__fill" style={{ width: asPercent(w ?? 0) }} />
      </div>

      <p className="hint">{concordanceMeaning(w)}</p>

      {w !== null ? (
        <p className="hint">
          W считается по суммам рангов, полученным сложением долей. Индивидуальные оценки для
          этого не нужны и не восстанавливаются.
        </p>
      ) : (
        <p className="hint">
          Для W нужны минимум два эксперта и ненулевой знаменатель формулы — иначе коэффициент
          не определён.
        </p>
      )}
    </div>
  );
}
