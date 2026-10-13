import { useCallback, useEffect, useState } from 'react';

import { inviteExperts } from '../../api/lobbies';
import { listContacts } from '../../api/contacts';
import { useMutation } from '../../hooks/useApi';
import { useLobbiesStore } from '../../store/lobbies';
import type { Contact, Invitation, LobbyDetail } from '../../types';
import { formatDateTime, truncate } from '../../utils/format';
import { parseInviteeInput, validateInviteeInput } from '../../utils/invites';
import { ContactsPanel } from '../Contacts/ContactsPanel';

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
        title="Скопировать код приглашения"
      >
        {copied === 'ok' ? 'скопировано' : 'код'}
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
        <strong>{invitation.username ?? <span className="muted">любой участник</span>}</strong>
        {invitation.open_slot ? <span className="hint"> · ссылка без адресата</span> : null}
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
  // Поле ввода: цифры = ID, буквы = ник. Смешивать можно — «12 alice» разберётся
  // само; разбор живёт в utils/invites, потому что форма создания лобби
  // разбирает строку ровно так же иначе пришлось бы держать две копии правил.
  const [who, setWho] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const { run, pending, error, clearError } = useMutation(inviteExperts);

  const invitations = lobby.invitations;
  const isActive = lobby.status === 'active';
  const slotsLeft = lobby.experts_required - invitations.length;
  const whoError = validateInviteeInput(who, 0, 100);

  // Книга подгружается здесь же, а не только на отдельной странице: её наполняют за
  //ранее, но приглашать по ней удобнее тут, где видно, кого лобби уже ждёт.
  const [contacts, setContacts] = useState<Contact[]>([]);
  const reloadContacts = useCallback(async () => {
    try {
      setContacts(await listContacts());
    } catch {
      // Молча: страница лобби не должна ломаться из-за книги. Приглашение по ID
      // работает и без неё — книга только ускоряет выбор.
      setContacts([]);
    }
  }, []);

  useEffect(() => {
    void reloadContacts();
  }, [reloadContacts]);

  async function handleAdd(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (whoError !== null) {
      setLocalError(whoError);
      return;
    }
    const value = who.trim();
    if (value === '') return;
    const added = await run(lobby.id, parseInviteeInput(value));
    if (added !== null) {
      setWho('');
      setLocalError(null);
      // Локально добавляем без полной перезагрузки: сервер уже подтвердил.
      setCurrent({ ...lobby, invitations: [...invitations, ...added] });
    }
  }

  async function handleOpenLink(): Promise<void> {
    const added = await run(lobby.id, { slots: 1 });
    if (added !== null) {
      setCurrent({ ...lobby, invitations: [...invitations, ...added] });
    }
  }

  /** Контакт подставляется в поле, а не отправляется сразу: отправку жмёт владелец. */
  function pickContact(contact: Contact): void {
    setLocalError(null);
    clearError();
    setWho((previous) =>
      previous.trim() === '' ? String(contact.id) : `${previous.trim()} ${contact.id}`,
    );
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
                <th>Код приглашения</th>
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
        <div className="rule-top stack stack--tight">
          <form className="stack stack--tight" onSubmit={(event) => void handleAdd(event)}>
            <div className="field" style={{ maxWidth: '26rem' }}>
              <label htmlFor="invite-who">Пригласить ещё одного</label>
              <div className="edit-row">
                <input
                  id="invite-who"
                  className="input"
                  value={who}
                  autoComplete="off"
                  placeholder="12 alice 13"
                  onChange={(event) => {
                    clearError();
                    setLocalError(null);
                    setWho(event.target.value);
                  }}
                />
                <button type="submit" className="btn" disabled={pending || who.trim() === ''}>
                  {pending ? 'Выдаём…' : 'Пригласить'}
                </button>
              </div>
              {localError !== null ? (
                <p className="hint hint--error" role="alert">
                  {localError}
                </p>
              ) : (
                <p className="hint">
                  Напишите <strong>ID</strong> (его видно в шапке) или имя пользователя.
                  Можно оба сразу через пробел: <span className="mono">12 alice</span>.
                </p>
              )}
            </div>
          </form>

          <ContactsPanel
          contacts={contacts}
          onChanged={reloadContacts}
          onPick={pickContact}
          pickedIds={parseInviteeInput(who).user_ids}
        />

          {/* Ссылка без адресата — когда не нужно знать, кто именно придёт. */}
          <div className="field" style={{ maxWidth: '26rem' }}>
            <label htmlFor="invite-open">Ссылка для любого</label>
            <div className="edit-row">
              <input
                id="invite-open"
                className="input"
                value="без адресата"
                readOnly
                aria-describedby="invite-open-hint"
              />
              <button
                type="button"
                className="btn"
                onClick={() => void handleOpenLink()}
                disabled={pending || slotsLeft <= 0}
              >
                {pending ? 'Выдаём…' : 'Выдать ссылку'}
              </button>
            </div>
            <p className="hint" id="invite-open-hint">
              Такую ссылку может открыть любой зарегистрированный. Им можно
              поделиться в общем чате — кто откроет, тот и участвует.
              {slotsLeft > 0 ? ` Осталось мест: ${slotsLeft}.` : ' Мест больше нет.'}
            </p>
          </div>

          {error !== null ? (
            <p className="hint hint--error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="hint">Голосование завершено — новых приглашений не выдать.</p>
      )}
    </section>
  );
}
