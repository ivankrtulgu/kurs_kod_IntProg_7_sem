import { useEffect } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';

import { VoteShell } from '../components/Voting/VoteShell';
import { useAuthStore } from '../store/auth';
import { useLobbiesStore } from '../store/lobbies';

export function VotePage(): JSX.Element {
  const params = useParams<{ id: string }>();
  const token = useAuthStore((state) => state.token);
  const lobby = useLobbiesStore((state) => state.current);
  const loading = useLobbiesStore((state) => state.currentLoading);
  const accessError = useLobbiesStore((state) => state.accessError);
  const fetchLobby = useLobbiesStore((state) => state.fetchLobby);

  const lobbyId = params.id === undefined ? Number.NaN : Number(params.id);
  const valid = Number.isInteger(lobbyId) && lobbyId > 0;

  useEffect(() => {
    if (token !== null && valid) void fetchLobby(lobbyId);
  }, [token, valid, lobbyId, fetchLobby]);

  if (token === null) {
    return <Navigate to="/login" replace state={{ from: `/lobbies/${String(lobbyId)}/vote` }} />;
  }
  if (!valid) return <Navigate to="/lobbies" replace />;

  if (loading && lobby === null) {
    return <div className="skeleton" style={{ height: '22rem' }} />;
  }

  if (accessError !== null) {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          {accessError.status === 403 ? '403' : accessError.status === 404 ? '404' : '∅'}
        </div>
        <h2>Голосование недоступно</h2>
        <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
          {accessError.message}
        </p>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          <Link to="/lobbies">К списку моих лобби</Link>
        </p>
      </div>
    );
  }

  if (lobby === null || lobby.id !== lobbyId) return <Navigate to={`/lobbies/${lobbyId}`} replace />;

  // Владелец не участник (§5.2), а повторная отправка вернула бы 409.
  if (lobby.is_owner) {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          ∅
        </div>
        <h2>Вы не эксперт этой сессии</h2>
        <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
          Владелец лобби не голосует: он видит итог и аудит-лог, но не подаёт оценки.
        </p>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          <Link to={`/lobbies/${lobbyId}`}>К лобби</Link>
        </p>
      </div>
    );
  }

  if (lobby.status === 'completed') {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          ∅
        </div>
        <h2>Сессия уже завершена</h2>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          <Link to={`/lobbies/${lobbyId}/results`}>Посмотреть итоги</Link>
        </p>
      </div>
    );
  }

  // §5.3, `has_voted` намеренно НЕ проверяется здесь. Эксперт, отправивший фазу 1
  // и ушедший на страницу лобби, возвращается кнопкой «назад» — и обязан увидеть
  // не «409, уже принято», а живой барьер: его приватный ключ и запечатанные доли
  // живы в памяти вкладки, и вторая фаза ещё выполнима. Прежний экран отсекал
  // его от собственной сессии навсегда (кнопка «Голосовать» на странице лобби у
  // проголосовавшего скрыта), из-за чего замороженные доли ждали бы расшифровки
  // вечно. Состояние «фаза 1 уже принята» теперь разбирает сам `VoteShell`.
  return <VoteShell lobby={lobby} />;
}
