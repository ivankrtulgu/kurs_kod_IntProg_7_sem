import type { ResultRow, Results } from '../../types';
import {
  asPercent,
  directionLabel,
  directionMetric,
  formatNumber,
  formatNullable,
  methodLabel,
  pluralNamed,
} from '../../utils/format';

export function ResultsTable({ results }: { results: Results }): JSX.Element {
  const hasBorda = results.borda_scores !== null;
  const best = results.ranking[0]?.total;
  const worst = results.ranking[results.ranking.length - 1]?.total;
  const span = best !== undefined && worst !== undefined ? Math.abs(worst - best) : 0;

  return (
    <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Место</th>
            <th>Альтернатива</th>
            <th>{results.direction === 'lower_better' ? 'Сумма рангов' : 'Сумма оценок'}</th>
            {hasBorda ? <th>Баллы Борда</th> : null}
            <th className="wide">Вес в итоге</th>
          </tr>
        </thead>
        <tbody>
          {results.ranking.map((row: ResultRow) => {
            // Чем ближе сумма к лучшей, тем длиннее полоса.
            const ratio = span === 0 ? 1 : 1 - Math.abs(row.total - (best ?? 0)) / span;
            return (
              <tr key={row.index} className={row.position === 1 ? 'is-top' : undefined}>
                <td className="num">
                  {row.position}
                  {row.position === 1 ? <span className="stamp stamp--top">лучшая</span> : null}
                </td>
                <td>{row.name}</td>
                <td className="num">
                  {formatNumber(row.total)}
                  {results.direction === 'lower_better' ? (
                    <span className="hint"> · меньше лучше</span>
                  ) : null}
                </td>
                {hasBorda ? <td className="num">{formatNullable(row.borda, 0)}</td> : null}
                <td className="wide">
                  <div className="meter">
                    <div className="meter__fill" style={{ width: asPercent(ratio) }} />
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function methodNote(method: string, results: Results): string {
  if (method === 'sum') return `базовый метод: ${directionMetric(results.direction)}`;
  if (method === 'borda') return 'ранжирование: максимум баллов побеждает';
  return 'согласованность группы с поправкой на ничьи';
}

/** §5.4 `methods` — какие формулы реально применились к этой сессии. */
export function MethodsPanel({ results }: { results: Results }): JSX.Element {
  return (
    <div className="card card--sunk stack stack--tight">
      <span className="caps">методы расчёта</span>
      <ul className="method-list">
        {results.methods.map((method) => (
          <li key={method} className="method">
            <span className="method__name">{methodLabel(method)}</span>
            <span className="method__note hint">{methodNote(method, results)}</span>
          </li>
        ))}
      </ul>
      <p className="hint">
        Направление «лучше» — <strong>{directionLabel(results.direction)}</strong>. Участников:{' '}
        {pluralNamed(results.participant_count, 'эксперт')}.
        {results.tie_correction_sum !== null && results.tie_correction_sum > 0
          ? ` Поправка на ничьи Σ T_k = ${formatNumber(results.tie_correction_sum)}.`
          : ' Ничьих не зафиксировано, поправка T_k = 0.'}
      </p>
    </div>
  );
}
