/**
 * Экран «строка замаскирована, но сервер её не принял».
 *
 * Форма здесь намеренно **не** показывается: маски уже выведены из пар ключей и
 * привязаны к контексту сессии, поэтому повтор возможен только один — ровно тем же
 * набором чисел. Предложить эксперту «исправить ввод и отправить снова» было бы
 * ложью: новое запечатывание вывело бы другие маски, и при уже частично записанном
 * на сервере наборе сумма по слоту перестала бы равняться сумме голосов — итог
 * молча разошёлся бы с оценками остальных.
 *
 * Поэтому единственное предложение — повторить отправку тем же набором; уйти со
 * страницы тоже можно: замаскированная строка переживёт переход.
 */
import { Link } from 'react-router-dom';

export function PhaseOneRetry({
  error,
  busy,
  onRetry,
}: {
  error: string | null;
  busy: boolean;
  onRetry: () => void;
}): JSX.Element {
  return (
    <section className="card stack" aria-labelledby="phase-one-retry-title">
      <div className="card__head stack stack--tight">
        <span className="caps">шаг 2 · отправлено</span>
        <h2 id="phase-one-retry-title" style={{ fontSize: 'var(--t-lg)' }}>
          Не получилось отправить
        </h2>
      </div>

      <p className="hint">
        Оценка уже подготовлена, изменить её нельзя. Попробуйте отправить ещё раз —
        уйдёт ровно то же самое, поэтому двойного голосования не получится.
      </p>

      {error !== null ? (
        <p className="note note--danger" role="alert">
          {error}
        </p>
      ) : null}

      <div className="btn-row">
        <button type="button" className="btn btn--primary" onClick={onRetry} disabled={busy}>
          {busy ? 'Отправляем…' : 'Повторить отправку'}
        </button>
        <Link className="btn btn--ghost" to="/lobbies">
          К списку лобби
        </Link>
      </div>
    </section>
  );
}
