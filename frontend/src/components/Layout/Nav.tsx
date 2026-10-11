import { NavLink } from 'react-router-dom';

import { useAuthStore } from '../../store/auth';

export function Nav(): JSX.Element {
  const token = useAuthStore((state) => state.token);
  const user = useAuthStore((state) => state.user);
  const logout = useAuthStore((state) => state.logout);

  return (
    <nav className="nav" aria-label="Основная навигация">
      {token !== null ? (
        <>
          <NavLink
            to="/lobbies"
            className={({ isActive }) => `nav__link${isActive ? ' is-active' : ''}`}
          >
            Мои лобби
          </NavLink>
          <NavLink
            to="/lobbies/new"
            className={({ isActive }) => `nav__link${isActive ? ' is-active' : ''}`}
          >
            Создать
          </NavLink>
          {user !== null ? (
            <div className="user-chip">
              <span className="user-chip__name" title={user.username}>
                {user.username}
              </span>
              <span className={`badge${user.role === 'owner' ? ' badge--wax' : ''}`}>
                {user.role === 'owner' ? 'владелец' : 'эксперт'}
              </span>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={logout}
                title="Завершить сеанс на этом устройстве"
              >
                Выйти
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <NavLink
            to="/login"
            className={({ isActive }) => `nav__link${isActive ? ' is-active' : ''}`}
          >
            Вход
          </NavLink>
          <NavLink
            to="/register"
            className={({ isActive }) => `nav__link${isActive ? ' is-active' : ''}`}
          >
            Регистрация
          </NavLink>
        </>
      )}
    </nav>
  );
}
