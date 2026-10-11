import { getAuditLog } from '../../api/results';
import { useAsync } from '../../hooks/useApi';
import { useLobbiesStore } from '../../store/lobbies';
import type { AuditEntry } from '../../types';
import { auditActionLabel, formatDateTime, pluralNamed } from '../../utils/format';

/**
 * §5.4 `GET /lobbies/{id}/audit` — только owner.
 *
 * Эксперту сервер отвечает `403`, и это ожидаемый результат, а не поломка,
 * поэтому панель просто не рисуется. Иначе по аналогии §3.4 аудит-лог
 * показывается владельцу как список «кто когда заходил», но без единой оценки.
 */
export function AuditLog({ lobbyId }: { lobbyId: number }): JSX.Element | null {
  const isOwner = useLobbiesStore((state) => state.current?.is_owner ?? false);
  const { data, error } = useAsync<AuditEntry[]>(
    (signal) => getAuditLog(lobbyId, signal),
    [lobbyId],
  );

  if (!isOwner) return null;

  return (
    <section className="card stack">
      <div className="card__head">
        <h3>Аудит-лог</h3>
        <span className="caps">
          только владелец{data !== null ? ` · ${pluralNamed(data.length, 'запись')}` : ''}
        </span>
      </div>

      {data === null ? (
        <p className="hint">{error ?? 'Загрузка…'}</p>
      ) : data.length === 0 ? (
        <p className="hint">Записей пока нет.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Действие</th>
                <th>Кто</th>
                <th>Когда</th>
              </tr>
            </thead>
            <tbody>
              {data.map((entry: AuditEntry, index: number) => (
                <tr key={`${entry.created_at}-${index}`}>
                  <td>{auditActionLabel(entry.action)}</td>
                  <td>
                    <strong>{entry.username}</strong>
                  </td>
                  <td className="muted small">{formatDateTime(entry.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
