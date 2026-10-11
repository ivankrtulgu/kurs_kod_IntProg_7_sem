import { Link, useNavigate } from 'react-router-dom';

import type { LobbyDetail } from '../../types';
import {
  directionLabel,
  formatDateTime,
  pluralNamed,
  progressRatio,
  statusLabel,
  votingTypeHint,
  votingTypeLabel,
} from '../../utils/format';
import { InvitationList } from './InvitationList';

export function LobbyDetails({ lobby }: { lobby: LobbyDetail }): JSX.Element {
  const navigate = useNavigate();
  const n = lobby.alternatives.length;
  const isOwner = lobby.is_owner;
  const isCompleted = lobby.status === 'completed';
  const submitted = lobby.submitted_count;
  const ratio = progressRatio(submitted, Math.max(lobby.experts_required, submitted));

  // Владелец не является участником (§5.2), поэтому голосовать не может.
  const canVote = !isOwner && !lobby.has_voted && !isCompleted;
  const voteNote = isOwner
    ? 'Вы владелец сессии. Оценки подают приглашённые эксперты — вы видите итог, но не голосуете.'
    : lobby.has_voted
      ? 'Ваши доли уже приняты. Изменить голосование нельзя — это цена конфиденциальности.'
      : null;

  return (
    <div className="stack reveal">
      <header className="page-head">
        <div>
          <p className="page-head__eyebrow">
            лобби №{lobby.id} · создано {formatDateTime(lobby.created_at, true)}
          </p>
          <h1>{lobby.title}</h1>
          {lobby.description !== null && lobby.description !== '' ? (
            <p className="lede" style={{ marginTop: 'var(--s-2)' }}>
              {lobby.description}
            </p>
          ) : null}
        </div>
        <div className="btn-row">
          {canVote ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => navigate(`/lobbies/${lobby.id}/vote`)}
            >
              Голосовать
            </button>
          ) : null}
          {isCompleted ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => navigate(`/lobbies/${lobby.id}/results`)}
            >
              Итоги и коэффициент W
            </button>
          ) : null}
        </div>
      </header>

      <div className="grid-3">
        <div className="card card--sunk stack stack--tight">
          <span className="caps">статус</span>
          <strong className={isCompleted ? '' : 'muted'}>
            {isCompleted ? statusLabel('completed') : statusLabel('active')}
          </strong>
          {lobby.completed_at !== null ? (
            <span className="hint">завершено {formatDateTime(lobby.completed_at)}</span>
          ) : null}
        </div>

        <div className="card card--sunk stack stack--tight">
          <span className="caps">способ агрегации</span>
          <strong>{votingTypeLabel(lobby.voting_type)}</strong>
          <span className="hint">
            {lobby.voting_type === 'ranking' || lobby.voting_type === 'ranking_with_ties'
              ? directionLabel('lower_better')
              : directionLabel('higher_better')}
          </span>
        </div>

        <div className="card card--sunk stack stack--tight">
          <span className="caps">долей на оценку (K)</span>
          <strong className="num">{lobby.experts_required}</strong>
          <span className="hint">
            {pluralNamed(lobby.joined_count, 'эксперт')} подключилось
          </span>
        </div>
      </div>

      <section className="card stack">
        <div className="card__head">
          <h3>Прогресс сбора</h3>
          <span className="num small">
            {submitted} / {lobby.experts_required}
          </span>
        </div>
        <div className={`meter${ratio >= 1 ? ' meter--done' : ''}`}>
          <div className="meter__fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
        </div>
        <p className="hint">
          {isCompleted
            ? 'Все доли собраны, сессия закрыта и результаты рассчитаны.'
            : `Сессия завершится автоматически, когда поступит ${pluralNamed(
                lobby.experts_required,
                'доля',
              )} от ${pluralNamed(lobby.experts_required, 'эксперт')}.`}
        </p>
        {voteNote !== null ? <p className="note note--indigo">{voteNote}</p> : null}
      </section>

      <section className="card stack">
        <div className="card__head">
          <h3>Альтернативы</h3>
          <span className="caps">
            {n} шт. {n === 1 ? '— лучшая первая' : ''}
          </span>
        </div>
        <p className="hint">{votingTypeHint(lobby.voting_type)}</p>
        <ol className="edit-list" style={{ listStyle: 'none' }}>
          {lobby.alternatives.map((name, index) => (
            <li key={`${index}-${name}`} className="edit-row">
              <span className="edit-row__index">{index + 1}</span>
              <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>{name}</span>
              {lobby.voting_type === 'scores' && lobby.score_min !== null && lobby.score_max !== null ? (
                <span className="badge">
                  {lobby.score_min}–{lobby.score_max}
                </span>
              ) : null}
            </li>
          ))}
        </ol>
        {lobby.voting_type === 'single_choice' ? (
          <p className="hint">Каждый эксперт выбирает ровно одну альтернативу.</p>
        ) : null}
      </section>

      {isOwner ? <InvitationList lobby={lobby} /> : null}

      {!isOwner && isCompleted ? (
        <p className="note note--ok">
          Сессия завершена.{' '}
          <Link to={`/lobbies/${lobby.id}/results`}>Посмотреть итоговый рейтинг и W</Link>.
        </p>
      ) : null}
    </div>
  );
}
