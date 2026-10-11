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

export interface LobbyListProps {
  lobbies: LobbySummary[];
  /**
   * Заголовок группы. `null` рисует все лобби одним списком — так ведёт себя
   * страница, а разделение нужно только там, где человек ищет «где я тут гость».
   */
  title?: string | null;
  hint?: string | null;
}

export function LobbyList({ lobbies, title = null, hint = null }: LobbyListProps): JSX.Element | null {
  // `null` для пустой группы: страница решает, что показывать, сама — иначе
  // «Участвую» рисовало бы пустой заголовок человеку без единого приглашения.
  if (lobbies.length === 0) return null;

  return (
    <section className="stack">
      {title !== null ? (
        <div className="stack stack--tight">
          <h2 className="section-title">{title}</h2>
          {hint !== null ? <p className="hint">{hint}</p> : null}
        </div>
      ) : null}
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
                  {/*
                    Пересечение показываем явно: владелец вправе быть и участником
                    собственного голосования, и молчаливое «вы владелец» скрывало бы
                    вторую роль — а именно она объясняет, почему у этой сессии есть
                    ваш слот.
                  */}
                  {lobby.is_owner && lobby.my_slot !== null ? (
                    <span className="badge badge--indigo">вы ещё и участник</span>
                  ) : null}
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
                  {pluralNamed(lobby.alternatives_count, 'альтернатива')} · требуется{' '}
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
    </section>
  );
}
