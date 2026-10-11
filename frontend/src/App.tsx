import { Navigate, Route, Routes } from 'react-router-dom';

import { AppShell } from './components/Layout/AppShell';
import { RequireAuth } from './components/Auth/RequireAuth';
import { ContactsPage } from './pages/ContactsPage';
import { CreateLobbyPage } from './pages/CreateLobbyPage';
import { JoinPage } from './pages/JoinPage';
import { LobbiesPage } from './pages/LobbiesPage';
import { LobbyPage } from './pages/LobbyPage';
import { LoginPage } from './pages/LoginPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { RegisterPage } from './pages/RegisterPage';
import { ResultsPage } from './pages/ResultsPage';
import { VotePage } from './pages/VotePage';

/**
 * Таблица маршрутов.
 *
 * Раньше здесь стоял комментарий, что защита «сделана в самих страницах» и
 * `RequireAuth` был бы второй копией правила. Это было неправдой: часть страниц
 * действительно показывала приглашение войти, но `CreateLobbyPage` — нет, и
 * открытие `/lobbies/new` без сессии показывало форму, а запрос уходил без
 * токена и возвращал «missing or invalid access token». Пользователь видел
 * сообщение об ошибке вместо формы входа.
 *
 * Теперь защита одна и на маршрутах: `RequireAuth` пропускает дальше только
 * с подтверждённым сеансом, а `state.from` возвращает на исходную страницу
 * после входа. Серверная проверка токена на каждом эндпоинте при этом остаётся
 * и не отменяется: клиентская проверка — удобство, а не безопасность.
 */
export function App(): JSX.Element {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<Navigate to="/lobbies" replace />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route element={<RequireAuth />}>
          <Route path="/lobbies" element={<LobbiesPage />} />
          <Route path="/lobbies/new" element={<CreateLobbyPage />} />
          <Route path="/contacts" element={<ContactsPage />} />
          <Route path="/lobbies/:id" element={<LobbyPage />} />
          <Route path="/lobbies/:id/vote" element={<VotePage />} />
          <Route path="/lobbies/:id/results" element={<ResultsPage />} />
          <Route path="/join" element={<JoinPage />} />
        </Route>
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
