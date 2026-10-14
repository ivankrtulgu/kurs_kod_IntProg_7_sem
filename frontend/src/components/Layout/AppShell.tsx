import { useEffect } from 'react';
import { Outlet } from 'react-router-dom';

import { Nav } from './Nav';
import { useBackgroundFinisher } from '../../hooks/useBackgroundFinisher';
import { useAuthStore } from '../../store/auth';

export function AppShell(): JSX.Element {
  const token = useAuthStore((state) => state.token);
  const verify = useAuthStore((state) => state.verify);
  const verified = useAuthStore((state) => state.verified);

  // Фоновое дожатие незавершённых голосований живёт здесь, а не на странице
  // голосования: эксперт, ушедший в лобби или перезагрузивший вкладку, всё равно
  // доводит своё участие до итога.
  useBackgroundFinisher();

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
              <span className="brand__tag">оценки остаются конфиденциальными</span>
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
            Сервер не видит ваших оценок: он получает только нечитаемые части и
            считает общую сумму.
          </span>
          <span className="mono xs">считается в браузере</span>
        </div>
      </footer>
    </div>
  );
}
