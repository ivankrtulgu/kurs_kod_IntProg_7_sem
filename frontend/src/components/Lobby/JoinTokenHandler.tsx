import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { joinLobby } from '../../api/lobbies';
import { acceptAndPublishKey } from '../../utils/acceptInvitationFlow';
import { useMutation } from '../../hooks/useApi';
import { useLobbiesStore } from '../../store/lobbies';

/**
 * §6 `/join?token=…` — активация одноразового токена и редирект на `/lobbies/:id`.
 *
 * §5.2 требует `POST /lobbies/{id}/join?token=…`, поэтому идентификатор лобби
 * едет вторым query-параметром (`?lobby=<id>&token=…`) — форма ссылки из
 * контракта сохранена, добавлен ровно один параметр.
 *
 * Запрос уходит ровно один раз: повторная отправка дала бы `409`, а экран
 * ожидания не должен слать бесконечный поток запросов.
 */
export function JoinTokenHandler({
  lobbyId,
  token,
}: {
  lobbyId: number | null;
  token: string | null;
}): JSX.Element {
  const navigate = useNavigate();
  const fetchLobby = useLobbiesStore((state) => state.fetchLobby);
  const { run } = useMutation(joinLobby);
  const started = useRef(false);
  const [message, setMessage] = useState<string | null>(null);

  const ready = lobbyId !== null && token !== null && token !== '';

  useEffect(() => {
    if (!ready || started.current) return;
    started.current = true;

    void (async () => {
      if (lobbyId === null || token === null) return;
      const result = await run(lobbyId, token);
      if (result === null) {
        setMessage('Не удалось активировать приглашение. Возможно, токен уже использован.');
        return;
      }
            // Ключ публикуется сразу после принятия, здесь же: ссылка-приглашение всё
      // равно открыта в браузере. Раньше ключ ждал открытия страницы голосования,
      // и человек, честно принявший приглашение по ссылке, числился «не
      // зашедшим» — барьер состава не мог закрыться.
      await acceptAndPublishKey(result.lobby_id);
      // Список лобби уже содержит сессию — обновляем его перед редиректом.
      await fetchLobby(result.lobby_id);
      navigate(`/lobbies/${result.lobby_id}`, { replace: true });
    })();
  }, [ready, lobbyId, token, run, navigate, fetchLobby]);

  if (!ready) {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          ∅
        </div>
        <h2>Ссылка-приглашение неполная</h2>
        <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
          Приглашение выглядит так:{' '}
          <span className="mono">/join?lobby=1&amp;token=…</span>. Попросите владельца прислать
          ссылку целиком.
        </p>
      </div>
    );
  }

  if (message !== null) {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          409
        </div>
        <h2>Приглашение не сработало</h2>
        <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
          {message}
        </p>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          <Link to="/lobbies">Перейти к списку лобби</Link>
        </p>
      </div>
    );
  }

  return (
    <div className="waiting">
      <div className="waiting__count">
        <span className="pulse" aria-hidden="true" />
        1
      </div>
      <h2>Активируем приглашение</h2>
      <p className="lede" style={{ margin: 0 }}>
        Приглашение проверяется на сервере. После этого лобби появится в вашем списке.
      </p>
    </div>
  );
}
