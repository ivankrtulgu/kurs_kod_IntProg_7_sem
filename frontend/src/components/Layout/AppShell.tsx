import { useEffect } from 'react';
import { Outlet } from 'react-router-dom';

import { Nav } from './Nav';
import { useAuthStore } from '../../store/auth';

export function AppShell(): JSX.Element {
  const token = useAuthStore((state) => state.token);
  const verify = useAuthStore((state) => state.verify);
  const verified = useAuthStore((state) => state.verified);

  useEffect(() => {
    // Токен из localStorage мог истечь: одна проверка `GET /auth/me` на сеанс.
    if (token !== null && !verified) void verify();
  }, [token, verified, verify]);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="topbar__inner">
          <div className="brand">
            <span className="brand__seal" aria-hidden="true">
              Σ
            </span>
            <span className="brand__text">
              <span className="brand__name">Конфиденциальное ранжирование</span>
              <span className="brand__tag">аддитивное разбиение секрета</span>
            </span>
          </div>
          <Nav />
        </div>
      </header>

      <main className="shell__main">
        <Outlet />
      </main>

      <footer className="shell__foot">
        <div className="shell__foot-inner">
          <span>
            Исходные оценки разбиваются на доли в браузере и не передаются на сервер: сервер видит
            только <span className="mono">K</span> случайных целых на альтернативу.
          </span>
          <span className="mono xs">SMPC · Web Crypto · W</span>
        </div>
      </footer>
    </div>
  );
}
