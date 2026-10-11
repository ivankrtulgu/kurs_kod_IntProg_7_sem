import { useState } from 'react';

import { inviteExperts } from '../../api/lobbies';
import { useMutation } from '../../hooks/useApi';
import { useLobbiesStore } from '../../store/lobbies';
import type { Invitation, LobbyDetail } from '../../types';
import { formatDateTime, truncate } from '../../utils/format';

/**
 * §6 задаёт маршрут `/join?token=…`, но §5.2 требует `POST /lobbies/{id}/join?token=…`
 * — идентификатор лобби нужен до вызова. Поэтому он едет вторым query-параметром:
 * форма ссылки остаётся ровно такой, как в контракте, плюс один параметр.
 */
function joinUrl(lobbyId: number, token: string): string {
  return `${window.location.origin}/join?lobby=${lobbyId}&token=${encodeURIComponent(token)}`;
}

function CopyableToken({ lobbyId, token }: { lobbyId: number; token: string }): JSX.Element {
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle');

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('ok');
    } catch {
      setCopied('fail');
    }
    window.setTimeout(() => setCopied('idle'), 2200);
  }

  return (
    <span className="btn-row" style={{ gap: 'var(--s-1)', flexWrap: 'nowrap' }}>
      <span className="token" title={token}>
        {truncate(token, 22)}
      </span>
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        onClick={() => void copy(token)}
        title="Скопировать сам токен"
      >
        {copied === 'ok' ? 'скопировано' : 'токен'}
      </button>
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        onClick={() => void copy(joinUrl(lobbyId, token))}
        title="Скопировать ссылку-приглашение целиком"
      >
        {copied === 'ok' ? 'ссылка ✓' : 'ссылка'}
      </button>
    </span>
  );
}

function InvitationRow({
  lobbyId,
  invitation,
}: {
  lobbyId: number;
  invitation: Invitation;
}): JSX.Element {
  return (
    <tr>
      <td>
        <strong>{invitation.username}</strong>
      </td>
      <td>
        <CopyableToken lobbyId={lobbyId} token={invitation.invite_token} />
      </td>
      <td>
        {invitation.token_used ? (
          <span className="badge badge--ok">вошёл</span>
        ) : (
          <span className="badge badge--warn">ожидает</span>
        )}
      </td>
      <td className="muted small">{formatDateTime(invitation.joined_at)}</td>
    </tr>
  );
}

export function InvitationList({ lobby }: { lobby: LobbyDetail }): JSX.Element {
  const setCurrent = useLobbiesStore((state) => state.setCurrent);
  const [username, setUsername] = useState('');
  const { run, pending, error, clearError } = useMutation(inviteExperts);

  const invitations = lobby.invitations;
  const isActive = lobby.status === 'active';

  async function handleAdd(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const name = username.trim();
    if (name === '') return;
    const added = await run(lobby.id, { usernames: [name] });
    if (added !== null) {
      setUsername('');
      // Локально добавляем без полной перезагрузки: сервер уже подтвердил.
      setCurrent({ ...lobby, invitations: [...invitations, ...added] });
    }
  }

  return (
    <section className="card stack">
      <div className="card__head">
        <h3>Приглашения</h3>
        <span className="caps">видно только владельцу</span>
      </div>

      {invitations.length === 0 ? (
        <p className="empty small">Приглашённых экспертов пока нет.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Эксперт</th>
                <th>Одноразовый токен</th>
                <th>Статус</th>
                <th>Вошёл</th>
              </tr>
            </thead>
            <tbody>
              {invitations.map((invitation) => (
                <InvitationRow key={invitation.invite_token} lobbyId={lobby.id} invitation={invitation} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {isActive ? (
        <form className="rule-top stack stack--tight" onSubmit={(event) => void handleAdd(event)}>
          <div className="field" style={{ maxWidth: '22rem' }}>
            <label htmlFor="invite-username">Пригласить ещё одного эксперта</label>
            <div className="edit-row">
              <input
                id="invite-username"
                className="input"
                value={username}
                autoComplete="off"
                placeholder="username"
                onChange={(event) => {
                  clearError();
                  setUsername(event.target.value);
                }}
              />
              <button type="submit" className="btn" disabled={pending || username.trim() === ''}>
                {pending ? 'Выдаём…' : 'Выдать токен'}
              </button>
            </div>
          </div>
          {error !== null ? (
            <p className="hint hint--error" role="alert">
              {error}
            </p>
          ) : null}
        </form>
      ) : (
        <p className="hint">Сессия завершена — новые приглашения не выдаются.</p>
      )}
    </section>
  );
}
