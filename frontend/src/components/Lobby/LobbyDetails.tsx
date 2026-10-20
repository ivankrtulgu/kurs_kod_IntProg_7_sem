import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { deleteLobby } from '../../api/lobbies';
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

/**
 * Удаление лобби владельцем.
 *
 * Отдельный компонент, а не кнопка в `LobbyDetails`, потому что удаление
 * необратимо и требует подтверждения: одного клика по «Удалить» на странице,
 * где рядом «Голосовать» и «Итоги», было бы слишком легко задеть не то.
 */
function DeleteLobbyButton({ lobbyId, title }: { lobbyId: number; title: string }): JSX.Element {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();

  if (asking) {
    return (
      <span className="stack stack--tight">
        <span className="note note--danger" role="alert">
          Удалить «{title}»? Отменить будет нельзя.
        </span>
        <span className="btn-row">
          <button
            type="button"
            className="btn btn--danger btn--sm"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void deleteLobby(lobbyId)
                .then(() => navigate('/lobbies', { replace: true }))
                .catch((caught: unknown) => {
                  setBusy(false);
                  setAsking(false);
                  setError(caught instanceof Error ? caught.message : String(caught));
                });
            }}
          >
            {busy ? 'Удаляем…' : 'Да, удалить'}
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={busy}
            onClick={() => setAsking(false)}
          >
            Оставить
          </button>
        </span>
      </span>
    );
  }

  return (
    <span className="stack stack--tight">
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        onClick={() => setAsking(true)}
      >
        Удалить лобби
      </button>
      {error !== null ? (
        <span className="note note--danger" role="alert">
          Не получилось удалить: {error}
        </span>
      ) : null}
    </span>
  );
}

export function LobbyDetails({ lobby }: { lobby: LobbyDetail }): JSX.Element {
  const navigate = useNavigate();
  const n = lobby.alternatives.length;
  const isOwner = lobby.is_owner;
  const isCompleted = lobby.status === 'completed';
  const submitted = lobby.submitted_count;
  const ratio = progressRatio(submitted, Math.max(lobby.experts_required, submitted));

  // Владелец голосует наравне с остальными, но только если пригласил сам себя и
  // принял приглашение — тогда у него есть слот, как у любого другого эксперта.
  const canVote = lobby.joined && !lobby.has_voted && !isCompleted;
  const voteNote = lobby.has_voted
    ? 'Ваша оценка уже принята. Изменить её нельзя — так оценки остаются конфиденциальными.'
    : lobby.joined || isCompleted
      ? null
      : lobby.my_slot !== null
        ? 'Приглашение ещё не принято — примите его, чтобы голосовать.'
        : isOwner
          ? 'Вы владелец сессии. Пригласите себя в списке приглашений, чтобы голосовать.'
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
          {isCompleted && (lobby.is_owner || lobby.share_results) ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => navigate(`/lobbies/${lobby.id}/results`)}
            >
              Итоги голосования
            </button>
          ) : null}
          {isOwner ? <DeleteLobbyButton lobbyId={lobby.id} title={lobby.title} /> : null}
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
          <span className="caps">нужно экспертов</span>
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
            ? 'Все оценки собраны, голосование закрыто и результаты рассчитаны.'
            : `Голосование завершится автоматически, когда оценят ${pluralNamed(
                lobby.experts_required,
                'эксперт',
              )}.`}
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
        lobby.share_results ? (
          <p className="note note--ok">
            Сессия завершена.{' '}
            <Link to={`/lobbies/${lobby.id}/results`}>Посмотреть итоговый рейтинг и W</Link>.
          </p>
        ) : (
          <p className="note">Сессия завершена. Итоги скрыты организатором: они видны только ему.</p>
        )
      ) : null}
    </div>
  );
}
