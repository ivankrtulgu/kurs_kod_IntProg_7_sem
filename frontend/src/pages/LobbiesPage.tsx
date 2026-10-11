import { useEffect } from 'react';
import { Link } from 'react-router-dom';

import { LobbyList } from '../components/Lobby/LobbyList';
import { useAuthStore } from '../store/auth';
import { useLobbiesStore } from '../store/lobbies';

export function LobbiesPage(): JSX.Element {
  const token = useAuthStore((state) => state.token);
  const lobbies = useLobbiesStore((state) => state.lobbies);
  const loading = useLobbiesStore((state) => state.listLoading);
  const error = useLobbiesStore((state) => state.listError);
  const fetchLobbies = useLobbiesStore((state) => state.fetchLobbies);

  useEffect(() => {
    if (token !== null) void fetchLobbies();
  }, [token, fetchLobbies]);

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
  const joined = lobbies.filter((lobby) => !lobby.is_owner);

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
            Создайте сессию и пригласите экспертов по одноразовым токенам — либо откройте
            присланную вам ссылку-приглашение.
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
