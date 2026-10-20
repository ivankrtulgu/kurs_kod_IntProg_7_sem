import { useEffect } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';

import { VoteShell } from '../components/Voting/VoteShell';
import { useAuthStore } from '../store/auth';
import { useLobbiesStore } from '../store/lobbies';

export function VotePage(): JSX.Element {
  const params = useParams<{ id: string }>();
  const token = useAuthStore((state) => state.token);
  const lobby = useLobbiesStore((state) => state.current);
  const accessError = useLobbiesStore((state) => state.accessError);
  const fetchLobby = useLobbiesStore((state) => state.fetchLobby);

  const lobbyId = params.id === undefined ? Number.NaN : Number(params.id);
  const valid = Number.isInteger(lobbyId) && lobbyId > 0;

  useEffect(() => {
    if (token !== null && valid) void fetchLobby(lobbyId);
  }, [token, valid, lobbyId, fetchLobby]);

  if (token === null) {
    return <Navigate to="/login" replace state={{ from: `/lobbies/${String(lobbyId)}/vote` }} />;
  }
  if (!valid) return <Navigate to="/lobbies" replace />;

  // Порядок проверок важен. На первом кадре стор ещё пуст (`current === null`,
// `currentLoading === false`), и проверка «это не то лобби» успевала сработать
// раньше ответа сервера: страница делала `replace` на `/lobbies/{id}` и голосование
// оказывалось недостижимым — редирект в ту же секунду, когда ключи уже собраны.
// Поэтому «ещё грузим» (`lobby === null` без ошибки) показываем скелетоном, а
// уводить разрешаем только когда загружено лобби с ДРУГИМ id.
if (accessError !== null) {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          {accessError.status === 403 ? '403' : accessError.status === 404 ? '404' : '∅'}
        </div>
        <h2>Голосование недоступно</h2>
        <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
          {accessError.message}
        </p>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          <Link to="/lobbies">К списку моих лобби</Link>
        </p>
      </div>
    );
  }

  if (lobby === null) return <div className="skeleton" style={{ height: '22rem' }} />;

  if (lobby.id !== lobbyId) return <Navigate to={`/lobbies/${lobbyId}`} replace />;

  // Владелец голосует наравне с остальными, ЕСЛИ он пригласил сам себя и принял
  // приглашение. Если приглашение не принято или его нет вовсе, слот не откроется,
  // и страница не его.
  if (!lobby.joined && !lobby.has_voted) {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          ∅
        </div>
        <h2>Вы не эксперт этой сессии</h2>
        <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
          {lobby.my_slot === null
            ? 'Владелец может участвовать в голосовании, но только если пригласил сам себя. В этом лобби вас в списке участников нет.'
            : 'Приглашение ещё не принято. Примите его в списке «Мои лобби», чтобы проголосовать.'}
        </p>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          <Link to={`/lobbies/${lobbyId}`}>К лобби</Link>
        </p>
      </div>
    );
  }

  if (lobby.status === 'completed') {
    return (
      <div className="deny">
        <div className="deny__mark" aria-hidden="true">
          ∅
        </div>
        <h2>Сессия уже завершена</h2>
        <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
          {lobby.is_owner || lobby.share_results ? (
            <Link to={`/lobbies/${lobbyId}/results`}>Посмотреть итоги</Link>
          ) : (
            'Итоги скрыты организатором: они видны только ему.'
          )}
        </p>
      </div>
    );
  }

  // §5.3, `has_voted` намеренно НЕ проверяется здесь. Эксперт, отправивший строку
  // и ушедший на страницу лобби, возвращается кнопкой «назад» — и обязан увидеть
  // не «409, уже принято», а живой барьер: его приватный ключ и замаскированная
  // строка живы в памяти вкладки, и повторная (идемпотентная) отправка ещё
  // выполнима. Прежний экран отсекал его от собственной сессии навсегда (кнопка
  // «Голосовать» на странице лобби у проголосовавшего скрыта), из-за чего строка
  // так и не дошла бы до сервера. Состояние «строка уже принята» теперь разбирает
  // сам `VoteShell`.
  return <VoteShell lobby={lobby} />;
}
