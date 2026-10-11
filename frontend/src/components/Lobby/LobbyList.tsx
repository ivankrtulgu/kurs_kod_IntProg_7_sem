import { Link } from 'react-router-dom';

import type { LobbySummary } from '../../types';
import { pluralNamed, progressRatio, statusLabel, truncate, votingTypeLabel } from '../../utils/format';

function statusBadge(lobby: LobbySummary): JSX.Element {
  if (lobby.status === 'completed') {
    return <span className="badge badge--ok">{statusLabel('completed')}</span>;
  }
  if (lobby.is_owner) {
    return <span className="badge badge--indigo">вы владелец</span>;
  }
  return <span className="badge badge--warn">{statusLabel('active')}</span>;
}

export function LobbyList({ lobbies }: { lobbies: LobbySummary[] }): JSX.Element {
  if (lobbies.length === 0) {
    return (
      <div className="empty">
        <p style={{ fontFamily: 'var(--font-display)', fontSize: 'var(--t-md)' }}>
          Пока нет ни одного лобби
        </p>
        <p className="small" style={{ marginTop: 'var(--s-2)' }}>
          Создайте сессию и пригласите экспертов по одноразовым токенам — либо откройте присланную
          вам ссылку-приглашение.
        </p>
      </div>
    );
  }

  return (
    <ul className="lobby-grid reveal" style={{ listStyle: 'none', padding: 0, margin: 0 }}>
      {lobbies.map((lobby, index) => {
        const done = lobby.submitted_count;
        const total = Math.max(lobby.experts_required, done);
        const ratio = progressRatio(done, total);
        return (
          <li key={lobby.id} style={{ '--i': index } as React.CSSProperties}>
            <Link to={`/lobbies/${lobby.id}`} className="lobby-card">
              <div className="lobby-card__meta">
                {statusBadge(lobby)}
                <span className="badge">{votingTypeLabel(lobby.voting_type)}</span>
                {lobby.has_voted ? <span className="badge badge--ok">вы проголосовали</span> : null}
              </div>

              <div>
                <h3 className="lobby-card__title">{lobby.title}</h3>
                {lobby.description !== null && lobby.description !== '' ? (
                  <p className="small muted" style={{ marginTop: 'var(--s-1)' }}>
                    {truncate(lobby.description, 140)}
                  </p>
                ) : null}
              </div>

              <p className="hint">
                {pluralNamed(lobby.alternatives.length, 'альтернатива')} · требуется{' '}
                {pluralNamed(lobby.experts_required, 'эксперт')}
              </p>

              <div className="lobby-card__foot">
                <span className="num small">
                  {done} / {lobby.experts_required}
                </span>
                <div className={`meter${ratio >= 1 ? ' meter--done' : ''}`}>
                  <div className="meter__fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
                </div>
              </div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
