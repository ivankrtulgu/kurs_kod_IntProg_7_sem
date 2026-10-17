import { useEffect } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { getResults } from '../api/results';
import { useAsync } from '../hooks/useApi';
import { useWebSocket } from '../hooks/useWebSocket';
import { useAuthStore } from '../store/auth';
import { useLobbiesStore } from '../store/lobbies';
import type { Results } from '../types';
import { formatDateTime, pluralNamed, votingTypeLabel } from '../utils/format';
import { AuditLog } from '../components/Results/AuditLog';
import { ConcordanceCard } from '../components/Results/ConcordanceCard';
import { MethodsPanel, ResultsTable } from '../components/Results/ResultsTable';

export function ResultsPage(): JSX.Element {
  const params = useParams<{ id: string }>();
  const navigate = useNavigate();
  const token = useAuthStore((state) => state.token);
  const lobby = useLobbiesStore((state) => state.current);
  const fetchLobby = useLobbiesStore((state) => state.fetchLobby);

  const lobbyId = params.id === undefined ? Number.NaN : Number(params.id);
  const valid = Number.isInteger(lobbyId) && lobbyId > 0;

  const { data, error, loading, reload } = useAsync<Results>(
    (signal) =>
      valid
        ? getResults(lobbyId, signal)
        : Promise.reject(new Error('Некорректный идентификатор лобби')),
    [lobbyId, valid],
  );
  const live = useWebSocket(valid ? lobbyId : null, token);

  useEffect(() => {
    if (lobby === null && valid) void fetchLobby(lobbyId);
  }, [lobby, valid, lobbyId, fetchLobby]);

  useEffect(() => {
    // Сессия закрылась, пока мы смотрели страницу: итог мог ещё не появиться.
    if (live.completed) reload();
  }, [live.completed, reload]);

  if (loading) {
    return (
      <div className="stack">
        <div className="skeleton" style={{ height: '4rem' }} />
        <div className="skeleton" style={{ height: '12rem' }} />
        <div className="skeleton" style={{ height: '18rem' }} />
      </div>
    );
  }

  if (error !== null || data === null) {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          ∅
        </div>
        <h2>Итоги пока недоступны</h2>
        <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
          {error ?? 'Нет данных'}
        </p>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          <Link to={valid ? `/lobbies/${lobbyId}` : '/lobbies'}>Вернуться к лобби</Link>
        </p>
      </div>
    );
  }

  const results = data;

  return (
    <div className="stack reveal">
      <header className="page-head">
        <div>
          <p className="page-head__eyebrow">
            лобби №{results.lobby_id} · {votingTypeLabel(results.voting_type)} ·{' '}
            {pluralNamed(results.participant_count, 'эксперт')}
          </p>
          <h1>{lobby?.title ?? `Итоги лобби №${results.lobby_id}`}</h1>
          <p className="lede" style={{ marginTop: 'var(--s-2)' }}>
            Итог рассчитан {formatDateTime(results.computed_at, true)}.
          </p>
        </div>
        <button type="button" className="btn" onClick={() => navigate(`/lobbies/${results.lobby_id}`)}>
          К лобби
        </button>
      </header>

      <div className="grid-2">
        {results.methods.includes('kendall_w') ? (
          <ConcordanceCard w={results.concordance_w} />
        ) : null}
        <MethodsPanel results={results} />
      </div>

      <section className="card stack">
        <div className="card__head">
          <h3>Итоговый рейтинг</h3>
          <span className="caps">{pluralNamed(results.ranking.length, 'альтернатива')}</span>
        </div>
        <ResultsTable results={results} />
        <p className="hint">
          В таблице только общие суммы по всем экспертам сразу. Чьи оценки дали каждую
          сумму — не показывается и не сохраняется.
        </p>
      </section>

      <AuditLog lobbyId={results.lobby_id} />
    </div>
  );
}
