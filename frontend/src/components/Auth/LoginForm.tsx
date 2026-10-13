import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { useAuthStore } from '../../store/auth';

export function LoginForm(): JSX.Element {
  const navigate = useNavigate();
  const location = useLocation();
  const login = useAuthStore((state) => state.login);
  const pending = useAuthStore((state) => state.pending);
  const error = useAuthStore((state) => state.error);
  const clearError = useAuthStore((state) => state.clearError);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  // Вернуться на страницу, с которой вышли на форму входа, — только если это
  // вообще не страница лобби. Ссылка вида `/lobbies/7` могла остаться в истории
  // от попытки открыть чужое или ещё не принятое приглашение: после входа
  // `RequireAuth` возвращал ровно туда, и человек сразу получал отказ
  // «только владелец или участник», ничего не понимая. Приглашение лежит в
  // списке, поэтому возвращаем в список.
  const requested = (location.state as { from?: string } | null)?.from;
  const from =
    requested === undefined || /^\/lobbies\/[^/]+/.test(requested) ? '/lobbies' : requested;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const ok = await login(username, password);
    if (ok) navigate(from, { replace: true });
  }

  return (
    <div className="auth-wrap reveal">
      <div className="auth-head">
        <p className="page-head__eyebrow">доступ к сессии</p>
        <h1>Вход</h1>
        <p className="lede" style={{ margin: '0 auto' }}>
          Войдите, чтобы участвовать в приглашённых лобби или открыть свои сессии.
        </p>
      </div>

      <form className="card stack" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <div className="field">
          <label htmlFor="login-username">Имя пользователя</label>
          <input
            id="login-username"
            className="input"
            name="username"
            autoComplete="username"
            autoFocus
            value={username}
            onChange={(event) => {
              clearError();
              setUsername(event.target.value);
            }}
          />
        </div>

        <div className="field">
          <label htmlFor="login-password">Пароль</label>
          <input
            id="login-password"
            className="input"
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => {
              clearError();
              setPassword(event.target.value);
            }}
          />
        </div>

        {error !== null ? (
          <p className="note note--danger" role="alert">
            {error}
          </p>
        ) : null}

        <button type="submit" className="btn btn--primary" disabled={pending}>
          {pending ? 'Проверяем…' : 'Войти'}
        </button>

        <p className="hint" style={{ textAlign: 'center' }}>
          Нет аккаунта? <Link to="/register">Зарегистрироваться</Link>
        </p>
      </form>
    </div>
  );
}
