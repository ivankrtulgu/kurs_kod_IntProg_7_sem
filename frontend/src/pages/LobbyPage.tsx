import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';

import { acceptInvitation, declineInvitation } from '../api/lobbies';
import { LobbyDetails } from '../components/Lobby/LobbyDetails';
import { useWebSocket } from '../hooks/useWebSocket';
import { useAuthStore } from '../store/auth';
import { useLobbiesStore } from '../store/lobbies';
import { pluralNamed } from '../utils/format';

export function LobbyPage(): JSX.Element {
  const params = useParams<{ id: string }>();
  const token = useAuthStore((state) => state.token);
  const lobby = useLobbiesStore((state) => state.current);
  const loading = useLobbiesStore((state) => state.currentLoading);
  const accessError = useLobbiesStore((state) => state.accessError);
  const fetchLobby = useLobbiesStore((state) => state.fetchLobby);
  const setCurrent = useLobbiesStore((state) => state.setCurrent);
  // Список нужен, чтобы найти непринятое приглашение именно на этот лобби:
  // сам `GET /lobbies/{id}` вернёт 403 и никогда не скажет, что приглашение есть.
  const lobbies = useLobbiesStore((state) => state.lobbies);
  const fetchLobbies = useLobbiesStore((state) => state.fetchLobbies);
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);

  const lobbyId = params.id === undefined ? Number.NaN : Number(params.id);
  const valid = Number.isInteger(lobbyId) && lobbyId > 0;
  const live = useWebSocket(valid ? lobbyId : null, token);

  useEffect(() => {
    if (token === null) return;
    // Список тянем всегда: на нём держится поиск непринятого приглашения.
    void fetchLobbies();
    // `lobby` is deliberately NOT a dependency here. `fetchLobby` replaces `current`
    // with a fresh object on every call, so depending on it re-runs this effect, which
    // fetches again, which replaces it again — an unbounded loop measured at roughly
    // 80 GET/s against the backend. The stale-lobby reset is read imperatively for the
    // same reason: it needs the value at this instant, not a subscription that fires
    // on every refresh.
    const stale = useLobbiesStore.getState().current;
    if (stale !== null && stale.id !== lobbyId) setCurrent(null);
    void fetchLobby(lobbyId);
  }, [token, lobbyId, fetchLobby, setCurrent, fetchLobbies]);

  /** Непринятое приглашение вызывающего на это лобби, если оно есть. */
  function pendingFor(id: number) {
    return lobbies.find(
      (item) => item.id === id && !item.joined && item.invite_token !== null,
    );
  }

  async function acceptInvite(id: number): Promise<void> {
    setBusy(true);
    try {
      await acceptInvitation(id);
      await fetchLobbies();
      await fetchLobby(id);
      navigate(`/lobbies/${id}/vote`);
    } finally {
      setBusy(false);
    }
  }

  async function refuseInvite(id: number): Promise<void> {
    setBusy(true);
    try {
      await declineInvitation(id);
      await fetchLobbies();
      navigate('/lobbies', { replace: true });
    } finally {
      setBusy(false);
    }
  }

  // Сессия только что закрылась: обновляем детали, чтобы появились итоги.
  useEffect(() => {
    if (live.completed) void fetchLobby(lobbyId);
  }, [live.completed, lobbyId, fetchLobby]);

  if (token === null) return <Navigate to="/login" replace state={{ from: `/lobbies/${String(lobbyId)}` }} />;
  if (!valid) return <Navigate to="/lobbies" replace />;

  if (loading && lobby === null) {
    return (
      <div className="stack">
        <div className="skeleton" style={{ height: '4rem' }} />
        <div className="skeleton" style={{ height: '16rem' }} />
      </div>
    );
  }

  if (accessError !== null) {
    // Приглашение, ещё не принятое, даёт тот же 403: вход в лобби закрыт до
    // активации, а попасть сюда можно из ссылки или из возврата на старый адрес
    // после входа. Показывать «Лобби недоступно» здесь бессмысленно — доступ
    // получить можно прямо сейчас, поэтому предлагаем принять приглашение.
    const invite = accessError.status === 403 ? pendingFor(lobbyId) : undefined;
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          {accessError.status === 403 ? '403' : accessError.status === 404 ? '404' : '∅'}
        </div>
        <h2>{invite ? 'Вас пригласили в это голосование' : 'Лобби недоступно'}</h2>
        <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
          {invite
            ? 'Присоединитесь, чтобы оценить варианты. Отказаться тоже можно — тогда приглашение просто исчезнет.'
            : accessError.message}
        </p>
        <div className="btn-row" style={{ justifyContent: 'center', marginTop: 'var(--s-4)' }}>
          {invite ? (
            <>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy}
                onClick={() => void acceptInvite(invite.id)}
              >
                Присоединиться
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                disabled={busy}
                onClick={() => void refuseInvite(invite.id)}
              >
                Отказаться
              </button>
            </>
          ) : null}
          <Link to="/lobbies">К списку моих лобби</Link>
        </div>
      </div>
    );
  }

  if (lobby === null) {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          ∅
        </div>
        <h2>Лобби не найдено</h2>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          <Link to="/lobbies">К списку моих лобби</Link>
        </p>
      </div>
    );
  }

  const done = live.submittedCount ?? lobby.submitted_count;
  const required = live.required ?? lobby.experts_required;

  return (
    <div className="stack">
      {!live.connected ? (
        <p className="hint" role="status">
          Канал обновлений не подключён
          {live.attempts > 0 ? ` (попытка ${live.attempts})` : ''}. Счётчик может отставать.
          {live.error !== null ? ` ${live.error}` : ''}
        </p>
      ) : null}

      <LobbyDetails lobby={lobby} />

      {lobby.status === 'active' ? (
        <p className="hint" style={{ textAlign: 'center' }}>
          Ответили: {done} из {required} · {pluralNamed(lobby.joined_count, 'эксперт')} подключилось
        </p>
      ) : null}
    </div>
  );
}
