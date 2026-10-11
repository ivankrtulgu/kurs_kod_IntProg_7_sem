import { Navigate, Route, Routes } from 'react-router-dom';

import { AppShell } from './components/Layout/AppShell';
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
 * §6 — таблица маршрутов. Защита сделана в самих страницах: `RequireAuth`
 * хранил бы вторую копию правила «нужен токен», а правило одно.
 */
export function App(): JSX.Element {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<Navigate to="/lobbies" replace />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route path="/lobbies" element={<LobbiesPage />} />
        <Route path="/lobbies/new" element={<CreateLobbyPage />} />
        <Route path="/lobbies/:id" element={<LobbyPage />} />
        <Route path="/lobbies/:id/vote" element={<VotePage />} />
        <Route path="/lobbies/:id/results" element={<ResultsPage />} />
        <Route path="/join" element={<JoinPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
