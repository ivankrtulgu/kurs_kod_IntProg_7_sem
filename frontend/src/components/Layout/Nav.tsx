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
            end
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
          {/* Книга живёт отдельной вкладкой, а не только внутри лобби: наполнить её
              надо ДО создания лобби, когда ни одного лобби ещё нет. */}
          <NavLink
            to="/contacts"
            className={({ isActive }) => `nav__link${isActive ? ' is-active' : ''}`}
          >
            Контакты
          </NavLink>
          {user !== null ? (
            <div className="user-chip">
              {/* ID показан рядом с ником не для красоты: по нему вас приглашают.
                  Без него нечего назвать собеседнику, а ник — это то, что человек
                  может забыть или перепутать в написании. */}
              <span className="user-chip__name" title={`Ваш ID: ${String(user.id)}`}>
                {user.username}
                <span className="user-chip__id">ID {user.id}</span>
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
