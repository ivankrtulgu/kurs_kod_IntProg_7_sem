import { useCallback, useEffect, useState } from 'react';

import { listContacts } from '../api/contacts';
import { listFriendRequests } from '../api/friendRequests';
import type { Contact, FriendRequests } from '../types';
import { ContactsPanel } from '../components/Contacts/ContactsPanel';
import { RequestsPanel } from '../components/Contacts/RequestsPanel';

const EMPTY_REQUESTS: FriendRequests = { incoming: [], outgoing: [] };

/**
 * Отдельная страница адресной книги.
 *
 * Книга нужна ДО создания лобби: владелец наполняет её заранее, а потом в форме
 * нового голосования просто жмёт нужные чипы. Поэтому это страница, а не часть
 * лобби — на момент наполнения лобби ещё не существует.
 */
export function ContactsPage(): JSX.Element {
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [requests, setRequests] = useState<FriendRequests>(EMPTY_REQUESTS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /**
   * Контакты и запросы перечитываются одним заходом: это два состояния одного
   * процесса, и после одобрения оба меняются одновременно. Две отдельные
   * перезагрузки показали бы на секунду несогласованный список.
   */
  const reload = useCallback(async () => {
    setError(null);
    try {
      const [book, pending] = await Promise.all([listContacts(), listFriendRequests()]);
      setContacts(book);
      setRequests(pending);
    } catch (cause: unknown) {
      setError(cause instanceof Error ? cause.message : 'Не удалось загрузить контакты');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <div className="stack reveal">
      <header className="stack stack--tight">
        <h1>Контакты</h1>
        <p className="muted">
          Список людей, которых вы приглашаете. Виден только вам и не связан с
          голосованием: здесь нет ничьих оценок и результатов.
        </p>
      </header>

      {error !== null ? (
        <p className="note note--danger" role="alert">
          {error}
        </p>
      ) : null}

      <RequestsPanel requests={requests} onChanged={reload} />

      <ContactsPanel contacts={contacts} onChanged={reload} loading={loading} />
    </div>
  );
}