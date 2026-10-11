import {
  approveFriendRequest,
  declineFriendRequest,
  withdrawFriendRequest,
} from '../../api/friendRequests';
import { useMutation } from '../../hooks/useApi';
import type { FriendRequests } from '../../types';
import { formatDateTime } from '../../utils/format';

/**
 * Запросы: кому я написал и кто написал мне.
 *
 * Это и есть проверка личности, которой не хватало прямому добавлению. Ник может
 * занять кто угодно, поэтому контакт появляется только здесь — когда человек сам
 * нажал «Одобрить». Пока он этого не сделал, его нельзя пригласить быстро, и это
 * осознанно: быстрое приглашение доступно только тем, кто подтвердил, что он есть.
 */
export function RequestsPanel({
  requests,
  onChanged,
}: {
  requests: FriendRequests;
  onChanged: () => void | Promise<void>;
}): JSX.Element {
  const approve = useMutation(approveFriendRequest);
  const decline = useMutation(declineFriendRequest);
  const withdraw = useMutation(withdrawFriendRequest);

  /**
 * Обновить список только если действие удалось: `run` отдаёт `null` при провале, а
 * успешные ответы `approve`/`decline` — полноценные объекты. Безусловный `onChanged`
 * после ошибки перечитывал бы список впустую и прятал текст ошибки.
 */
  async function decide(
    action: (id: number) => Promise<unknown>,
    requestId: number,
  ): Promise<void> {
    const result = await action(requestId);
    if (result !== null) await onChanged();
  }
const problem = approve.error ?? decline.error ?? withdraw.error;

  return (
    <section className="card stack">
      <div className="card__head">
        <h3>Запросы</h3>
        <span className="caps">подтвердите, что это вы</span>
      </div>

      {problem !== null ? (
        <p className="hint hint--error" role="alert">
          {problem}
        </p>
      ) : null}

      {/* Both sections are always shown, even when empty. Hiding them made the page
          look like the feature was missing: a fresh account showed only "Запросов нет"
          and gave no sign that incoming and outgoing were two separate lists. */}
      <div className="stack stack--tight">
        <span className="caps">вам пишут</span>
        {requests.incoming.length === 0 ? (
          <p className="empty small">Входящих запросов нет.</p>
        ) : (
          <div className="edit-list">
            {requests.incoming.map((request) => (
              <div className="edit-row" key={request.id}>
                <span className="edit-row__index">
                  от {request.from_username} · ID {request.from_user_id}
                </span>
                <span className="muted small">{formatDateTime(request.created_at)}</span>
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={approve.pending || decline.pending}
                  onClick={() => void decide(approve.run, request.id)}
                >
                  Одобрить
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={approve.pending || decline.pending}
                  onClick={() => void decide(decline.run, request.id)}
                >
                  Отклонить
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="stack stack--tight">
        <span className="caps">вы отправили</span>
        {requests.outgoing.length === 0 ? (
          <p className="empty small">Исходящих запросов нет.</p>
        ) : (
          <div className="edit-list">
            {requests.outgoing.map((request) => (
              <div className="edit-row" key={request.id}>
                <span className="edit-row__index">
                  {request.to_username} · ID {request.to_user_id}
                </span>
                <span className="muted small">
                  ждём ответа · {formatDateTime(request.created_at)}
                </span>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  disabled={withdraw.pending}
                  onClick={() => void decide(withdraw.run, request.id)}
                >
                  Отозвать
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}