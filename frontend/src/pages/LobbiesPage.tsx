import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { declineInvitation } from '../api/lobbies';
import { acceptAndPublishKey } from '../utils/acceptInvitationFlow';
import { describeError } from '../api/client';
import { LobbyList } from '../components/Lobby/LobbyList';
import { useAuthStore } from '../store/auth';
import { useLobbiesStore } from '../store/lobbies';
import { pluralNamed } from '../utils/format';

export function LobbiesPage(): JSX.Element {
  const token = useAuthStore((state) => state.token);
  const lobbies = useLobbiesStore((state) => state.lobbies);
  const loading = useLobbiesStore((state) => state.listLoading);
  const error = useLobbiesStore((state) => state.listError);
  const fetchLobbies = useLobbiesStore((state) => state.fetchLobbies);
  const navigate = useNavigate();
  // `busyId` держит ровно одну карточку заблокированной: без него два быстрых
  // клика по «Присоединиться» слали два запроса и второй падал с 409.
  const [busyId, setBusyId] = useState<number | null>(null);
  const [inviteError, setInviteError] = useState<number | null>(null);
  const [inviteErrorText, setInviteErrorText] = useState('');

  useEffect(() => {
    if (token !== null) void fetchLobbies();
  }, [token, fetchLobbies]);

  /**
   * Принять приглашение и сразу опубликовать ключ слота.
   *
   * Раньше здесь вызывался только `acceptInvitation`, а ключ публиковался позже —
   * уже на странице голосования. Из-за этого принявший приглашение оставался
   * «не зашедшим» для барьера состава и все трое видели экран ожидания.
   */
  async function accept(lobbyId: number): Promise<void> {
    setBusyId(lobbyId);
    setInviteError(null);
    try {
      await acceptAndPublishKey(lobbyId);
      await fetchLobbies();
      navigate(`/lobbies/${lobbyId}/vote`);
    } catch (caught) {
      setInviteError(lobbyId);
      setInviteErrorText(describeError(caught));
      setBusyId(null);
    }
  }

  /** Отказаться: приглашение исчезает, ничего принято не будет. */
  async function decline(lobbyId: number): Promise<void> {
    setBusyId(lobbyId);
    setInviteError(null);
    try {
      await declineInvitation(lobbyId);
      await fetchLobbies();
      setBusyId(null);
    } catch (caught) {
      setInviteError(lobbyId);
      setInviteErrorText(describeError(caught));
      setBusyId(null);
    }
  }

  if (token === null) {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          ∅
        </div>
        <h2>Нужен вход</h2>
        <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
          Список лобби доступен только авторизованным участникам.
        </p>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          <Link to="/login">Войти</Link> · <Link to="/register">Зарегистрироваться</Link>
        </p>
      </div>
    );
  }

  const owned = lobbies.filter((lobby) => lobby.is_owner);
  // Приглашение, ещё не принятое: токен есть, значит ссылку можно открыть самому.
  // Раньше такие лобби не попадали в ответ вообще, и приглашённый видел пустой
  // список, а при попытке открыть лобби — отказ «только владелец или участник».
  // Владелец тоже попадает сюда, если пригласил сам себя: иначе слот есть, а
  // принять приглашение нечем.
  const pending = lobbies.filter(
    (lobby) => !lobby.joined && lobby.invite_token !== null,
  );
  const joined = lobbies.filter(
    (lobby) => !lobby.is_owner && !pending.includes(lobby),
  );

  return (
    <div className="stack">
      <header className="page-head">
        <div>
          <p className="page-head__eyebrow">ваши сессии</p>
          <h1>Мои лобби</h1>
          <p className="lede" style={{ marginTop: 'var(--s-2)' }}>
            Разделено на те, где вы владелец, и те, куда вас пригласили.
          </p>
        </div>
        <Link to="/lobbies/new" className="btn btn--primary">
          Создать лобби
        </Link>
      </header>

      {loading && lobbies.length === 0 ? (
        <div className="lobby-grid">
          {[0, 1, 2].map((index) => (
            <div key={index} className="skeleton" style={{ height: '11rem' }} />
          ))}
        </div>
      ) : error !== null ? (
        <div className="card stack">
          <p className="note note--danger" role="alert">
            {error}
          </p>
          <div>
            <button type="button" className="btn" onClick={() => void fetchLobbies()}>
              Повторить
            </button>
          </div>
        </div>
      ) : lobbies.length === 0 ? (
        <div className="empty">
          <p style={{ fontFamily: 'var(--font-display)', fontSize: 'var(--t-md)' }}>
            Пока нет ни одного лобби
          </p>
          <p className="small" style={{ marginTop: 'var(--s-2)' }}>
            Создайте сессию и пригласите экспертов по ссылкам. Если вас пригласили —
            приглашение появится здесь, под кнопкой «Присоединиться».
          </p>
        </div>
      ) : (
        <>
          {/*
            Группы не пересекаются: лобби, где вы владелец, попадает только в первую.
            Пересечение возможно только по другой оси — вы владелец И участник своего
            же голосования, — и оно показано бейджем на карточке, а не второй копией
            списка: две копии одного лобби выглядели бы как два разных голосования.
          */}
          {pending.length > 0 ? (
            <section className="stack">
              <h2 className="section-title">Приглашения</h2>
              <p className="hint">
                Вас пригласили оценить варианты. Нажмите «Присоединиться», чтобы
                начать голосование, или «Отказаться» — тогда приглашение исчезнет.
              </p>
              <div className="lobby-grid">
                {pending.map((lobby) => (
                  <article key={lobby.id} className="lobby-card">
                    <div className="lobby-card__head">
                      <h3 className="lobby-card__title">{lobby.title}</h3>
                      <span className="badge badge--indigo">приглашение</span>
                    </div>
                    {lobby.description ? <p className="small">{lobby.description}</p> : null}
                    <p className="hint">
                      {lobby.alternatives_count}{' '}
                      {pluralNamed(lobby.alternatives_count, 'вариант')} · нужно{' '}
                      {lobby.experts_required} экспертов
                    </p>
                    {inviteError === lobby.id ? (
                      <p className="note note--danger" role="alert">
                        Не получилось: {inviteErrorText}
                      </p>
                    ) : null}
                    <div className="lobby-card__foot btn-row">
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        disabled={busyId === lobby.id}
                        onClick={() => void accept(lobby.id)}
                      >
                        {busyId === lobby.id ? 'Подключаем…' : 'Присоединиться'}
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        disabled={busyId === lobby.id}
                        onClick={() => void decline(lobby.id)}
                      >
                        Отказаться
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          ) : null}
          <LobbyList
            lobbies={owned}
            title="Созданные мной"
            hint={owned.some((lobby) => lobby.my_slot !== null) ? 'Вы участник собственного голосования — это разрешено.' : null}
          />
          <LobbyList lobbies={joined} title="Участвую" />
        </>
      )}
    </div>
  );
}
