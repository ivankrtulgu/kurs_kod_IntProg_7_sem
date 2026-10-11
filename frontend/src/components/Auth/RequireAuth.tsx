/**
 * Проверка входа перед маршрутом.
 *
 * Раньше страницы лобби были доступны без входа: маршруты объявлялись без
 * защиты, и открытие `/lobbies/new` без сессии приводило к тому, что форма
 * отображалась, а запрос уходил без токена и возвращал
 * «missing or invalid access token». Пользователь видел пустой интерфейс и
 * сообщение об ошибке вместо формы входа — выглядит как поломка приложения,
 * хотя это штатный отказ сервера.
 *
 * Сервер проверяет токен на каждом защищённом эндпоинте, и это правильно:
 * клиентская проверка не замена серверной, а удобство. Она нужна, чтобы
 * не показывать интерфейс тому, кто не войдёт, и чтобы сохранить адрес
 * страницы для возврата после входа.
 */

import { Navigate, Outlet, useLocation } from 'react-router-dom';

import { useAuthStore } from '../../store/auth';

export function RequireAuth(): JSX.Element {
  const token = useAuthStore((state) => state.token);
  const verified = useAuthStore((state) => state.verified);
  const location = useLocation();

  // Токена нет — проверять нечего, и ждать проверки бессмысленно:
  // `verified` останется false, потому что проверять нечего.
  if (token === null) {
    return <Navigate to="/login" state={{ from: location }} replace />;
  }

  // Токен есть, но ещё не подтверждён запросом `GET /auth/me`: показываем
  // заглушку, чтобы не мигнул интерфейс приватной страницы.
  if (!verified) {
    return (
      <div className="stack">
        <p className="hint">Проверяем сеанс…</p>
      </div>
    );
  }

  return <Outlet />;
}
