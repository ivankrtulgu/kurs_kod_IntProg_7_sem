import { useState } from 'react';

import { forgetContact, patchContact } from '../../api/contacts';
import { sendFriendRequest } from '../../api/friendRequests';
import { useMutation } from '../../hooks/useApi';
import type { Contact } from '../../types';
import { formatDateTime } from '../../utils/format';

/**
 * Адресная книга: отправить запрос и работать с уже подтверждёнными контактами.
 *
 * Общая панель для трёх экранов — «Контакты», форма создания лобби и страница лобби.
 * Одна копия нужна потому, что правила набора неочевидны и обязаны совпадать: книга
 * личная, ярлык принадлежит владельцу, а добавить человека можно только запросом,
 * потому что ник не доказывает личность.
 *
 * Про оценки: здесь их нет и быть не может. Таблица `contacts` хранит два id, дату и
 * пометку — столбца под оценку в ней не существует.
 */

/** Зеркалит `contacts_label_length` в `004_contact_labels.sql`. */
const LABEL_MAX = 64;
const LABEL_MAX_ERROR = `Не длиннее ${LABEL_MAX} символов`;

/**
 * `onPick` may be absent (the contacts screen itself) or present (the two screens
 * with an invite field). When it is present, the row is told which ids are already in
 * that field, so a second click on the same chip is refused instead of appending a
 * duplicate — the previous behaviour produced "Один и тот же ID указан дважды", which
 * reads like a mistake in the user's typing rather than a repeated click of their own.
 */
export interface ContactsPanelProps {
  contacts: readonly Contact[];
  /** Вызывается после любого изменения — список на экране перечитывается с сервера. */
  onChanged: () => void | Promise<void>;
  onPick?: (contact: Contact) => void;
  /** Токены, уже подставленные в поле приглашения; используются только с `onPick`. */
  pickedIds?: readonly number[];
  loading?: boolean;
  pickLabel?: string;
}

export function ContactsPanel({
  contacts,
  onChanged,
  onPick,
  pickedIds = [],
  loading = false,
  pickLabel = 'Выбрать',
}: ContactsPanelProps): JSX.Element {
  const [who, setWho] = useState('');
  const [label, setLabel] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  const send = useMutation(sendFriendRequest);
  const patch = useMutation(patchContact);
  const forget = useMutation(forgetContact);

  /** Токен — цифры или нет — решает, ID это или ник (§5.2, тот же разбор, что в приглашении). */
  function targetFrom(value: string): { user_id?: number; username?: string } | null {
    const token = value.replace(/^#/, '').trim();
    if (token === '') return null;
    return /^\d+$/.test(token) ? { user_id: Number(token) } : { username: token };
  }

  async function handleSend(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const target = targetFrom(who);
    if (target === null) return;
    const trimmed = label.trim();
    if (trimmed.length > LABEL_MAX) {
      setNotice(LABEL_MAX_ERROR);
      return;
    }
    const sent = await send.run({ ...target, label: trimmed === '' ? null : trimmed });
    if (sent !== null) {
      setWho('');
      setLabel('');
      setNotice('Запрос отправлен — человек появится в контактах, когда подтвердит.');
      await onChanged();
    }
  }

  async function handleRename(contact: Contact): Promise<void> {
    const trimmed = editingLabel.trim();
    if (trimmed.length > LABEL_MAX) {
      setNotice(LABEL_MAX_ERROR);
      return;
    }
    const updated = await patch.run(contact.id, { label: trimmed === '' ? null : trimmed });
    if (updated !== null) {
      setEditingId(null);
      setNotice(null);
      await onChanged();
    }
  }

  /**
 * `run` отдаёт `null` при провале, а эндпоинты без тела возвращают `true` при
 * успехе (`apiNoContent`) — иначе «успех ли это» нельзя отличить от ошибки, и
 * удалённый контакт остался бы на экране до перезагрузки страницы.
 */
async function handleForget(contact: Contact): Promise<void> {
  const done = await forget.run(contact.id);
  if (done !== null) await onChanged();
}

  const problem = notice ?? send.error ?? patch.error ?? forget.error;

  return (
    <section className="card stack">
      <form className="stack stack--tight" onSubmit={(event) => void handleSend(event)}>
        <div className="field">
          <label htmlFor="contact-who">Добавить человека</label>
          <div className="edit-row">
            <input
              id="contact-who"
              className="input"
              value={who}
              autoComplete="off"
              placeholder="ID или имя пользователя"
              onChange={(event) => {
                send.clearError();
                setNotice(null);
                setWho(event.target.value);
              }}
            />
            <input
              className="input"
              value={label}
              maxLength={LABEL_MAX}
              placeholder="Как его называть (необязательно)"
              aria-label="Своё название для контакта"
              onChange={(event) => {
                send.clearError();
                setNotice(null);
                setLabel(event.target.value);
              }}
            />
            <button type="submit" className="btn" disabled={send.pending || who.trim() === ''}>
              {send.pending ? 'Отправляем…' : 'Отправить запрос'}
            </button>
          </div>
          <p className="hint">
            Напишите ID или имя пользователя. Человек получит запрос и должен нажать
            «Одобрить» — только после этого его можно будет приглашать одной кнопкой.
            Своё название видите только вы.
          </p>
        </div>
      </form>

      {problem !== null ? (
        <p className="hint hint--error" role="alert">
          {problem}
        </p>
      ) : null}

      {loading && contacts.length === 0 ? (
        <p className="empty small">Загружаем…</p>
      ) : contacts.length === 0 ? (
        <p className="empty small">
          Подтверждённых контактов пока нет. Отправьте запрос — и человек появится здесь
          после того, как он его одобрит.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Кто</th>
                <th>ID</th>
                <th>Добавлен</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {contacts.map((contact) => {
                const editing = editingId === contact.id;
                return (
                  <tr key={contact.id}>
                    <td>
                      {editing ? (
                        <input
                          className="input"
                          value={editingLabel}
                          maxLength={LABEL_MAX}
                          autoFocus
                          aria-label={`Своё название для ${contact.username}`}
                          onChange={(event) => setEditingLabel(event.target.value)}
                        />
                      ) : (
                        <>
                          <strong>{contact.label ?? contact.username}</strong>
                          {contact.label !== null ? (
                            <span className="muted"> · {contact.username}</span>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="mono">{contact.id}</td>
                    <td className="muted small">{formatDateTime(contact.created_at)}</td>
                    <td>
                      <div className="btn-row" style={{ justifyContent: 'flex-end' }}>
                        {editing ? (
                          <>
                            <button
                              type="button"
                              className="btn btn--sm"
                              disabled={patch.pending}
                              onClick={() => void handleRename(contact)}
                            >
                              {patch.pending ? 'Сохраняем…' : 'Сохранить'}
                            </button>
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              onClick={() => setEditingId(null)}
                            >
                              Отмена
                            </button>
                          </>
                        ) : (
                          <>
                            {onPick !== undefined ? (
                              <button
                                type="button"
                                className="btn btn--ghost btn--sm"
                                title={
                                  pickedIds.includes(contact.id)
                                    ? 'Уже добавлен в приглашение'
                                    : 'Подставить этого человека в приглашение'
                                }
                                disabled={pickedIds.includes(contact.id)}
                                onClick={() => onPick(contact)}
                              >
                                {pickedIds.includes(contact.id) ? 'добавлен' : pickLabel}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              aria-label={`Переименовать контакт ${contact.username}`}
                              onClick={() => {
                                setEditingId(contact.id);
                                setEditingLabel(contact.label ?? '');
                              }}
                            >
                              Переименовать
                            </button>
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              aria-label={`Забыть контакт ${contact.username}`}
                              onClick={() => void handleForget(contact)}
                            >
                              Забыть
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}