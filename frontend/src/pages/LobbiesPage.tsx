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

  return (
    <div className="stack">
      <header className="page-head">
        <div>
          <p className="page-head__eyebrow">ваши сессии</p>
          <h1>Мои лобби</h1>
          <p className="lede" style={{ marginTop: 'var(--s-2)' }}>
            Здесь собраны сессии, где вы владелец или приглашённый эксперт.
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
      ) : (
        <LobbyList lobbies={lobbies} />
      )}
    </div>
  );
}
