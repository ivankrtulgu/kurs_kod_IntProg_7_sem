/**
 * Экран «фаза 1 запечатана, но сервер не принял».
 *
 * Форма здесь намеренно **не** показывается: конверты уже зашифрованы под чужие
 * ключи и подписаны солью всей сессии, поэтому повтор возможен только один — тем
 * же самым набором байтов. Предложить эксперту «исправить ввод и отправить
 * снова» было бы ложью: новый ввод дал бы другое разбиение секрета, и при уже
 * частично записанном на сервере наборе мой `A_k` сложился бы из долей разных
 * разбиений — сумма молча разошлась бы с оценками остальных.
 *
 * Поэтому единственное предложение — повторить отправку, а уйти со страницы
 * можно: запечатанный голос живёт в памяти вкладки и переживёт переход.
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
