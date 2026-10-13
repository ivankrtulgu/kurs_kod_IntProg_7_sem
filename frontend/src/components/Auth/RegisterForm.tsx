import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { useAuthStore } from '../../store/auth';

const USERNAME_MIN = 3;
const USERNAME_MAX = 64;
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 128;

export function RegisterForm(): JSX.Element {
  const navigate = useNavigate();
  const location = useLocation();
  const register = useAuthStore((state) => state.register);
  const pending = useAuthStore((state) => state.pending);
  const error = useAuthStore((state) => state.error);
  const clearError = useAuthStore((state) => state.clearError);

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');

  // После регистрации всегда попадаем в список лобби, даже если до этого
  // пробовали открыть конкретное лобби: у новичка нет ни доступа, ни принятого
  // приглашения, и возврат на `/lobbies/{id}` вёл бы на страницу с отказом.
  const requested = (location.state as { from?: string } | null)?.from;
  const from =
    requested === undefined || /^\/lobbies\/[^/]+/.test(requested) ? '/lobbies' : requested;

  const usernameLength = username.trim().length;
  const usernameOk = usernameLength >= USERNAME_MIN && usernameLength <= USERNAME_MAX;
  const passwordOk = password.length >= PASSWORD_MIN && password.length <= PASSWORD_MAX;
  const confirmOk = confirm === '' || confirm === password;
  const canSubmit = usernameOk && passwordOk && confirm === password && !pending;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (confirm !== password) return;
    const ok = await register(username, password);
    if (ok) navigate(from, { replace: true });
  }

  return (
    <div className="auth-wrap reveal">
      <div className="auth-head">
        <p className="page-head__eyebrow">новый участник</p>
        <h1>Регистрация</h1>
        <p className="lede" style={{ margin: '0 auto' }}>
          Один аккаунт работает и как владелец лобби, и как эксперт.
        </p>
      </div>

      <form className="card stack" onSubmit={(event) => void handleSubmit(event)} noValidate>
        <div className="field">
          <label htmlFor="reg-username">Имя пользователя</label>
          <input
            id="reg-username"
            className="input"
            name="username"
            autoComplete="username"
            autoFocus
            value={username}
            onChange={(event) => {
              clearError();
              setUsername(event.target.value);
            }}
            aria-describedby="reg-username-hint"
          />
          <span
            id="reg-username-hint"
            className={`hint${username.length > 0 && !usernameOk ? ' hint--error' : ''}`}
          >
            {USERNAME_MIN}–{USERNAME_MAX} символов. Имя должно быть уникальным.
          </span>
        </div>

        <div className="field">
          <label htmlFor="reg-password">Пароль</label>
          <input
            id="reg-password"
            className="input"
            name="password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => {
              clearError();
              setPassword(event.target.value);
            }}
            aria-describedby="reg-password-hint"
          />
          <span
            id="reg-password-hint"
            className={`hint${password.length > 0 && !passwordOk ? ' hint--error' : ''}`}
          >
            {PASSWORD_MIN}–{PASSWORD_MAX} символов.
          </span>
        </div>

        <div className="field">
          <label htmlFor="reg-confirm">Пароль ещё раз</label>
          <input
            id="reg-confirm"
            className="input"
            name="confirm"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(event) => {
              clearError();
              setConfirm(event.target.value);
            }}
          />
          {confirm !== '' && !confirmOk ? (
            <span className="hint hint--error">Пароли не совпадают</span>
          ) : null}
        </div>

        {error !== null ? (
          <p className="note note--danger" role="alert">
            {error}
          </p>
        ) : null}

        <button type="submit" className="btn btn--primary" disabled={!canSubmit}>
          {pending ? 'Создаём…' : 'Зарегистрироваться'}
        </button>

        <p className="hint" style={{ textAlign: 'center' }}>
          Уже есть аккаунт? <Link to="/login">Войти</Link>
        </p>
      </form>
    </div>
  );
}
