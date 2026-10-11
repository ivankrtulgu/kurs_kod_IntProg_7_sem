/**
 * Экран фазы 2: расшифровка инбокса, суммирование столбца и публикация `A_k`.
 *
 * Что показывается, определяется тремя независимыми признаками, а не одним
 * «успех/неуспех»: расшифровка идёт с живым прогрессом по конвертам, 409 от
 * сервера означает «слот уже опубликовал» (это не поломка), а ошибка расшифровки
 * намеренно показана общим текстом без указания причины — иначе она сама стала
 * бы оракулом для подбора шифротекста.
 *
 * Сумма столбца `A_k[j]` — сумма случайных величин, а не чья-то оценка, поэтому
 * ни одно промежуточное значение здесь не печатается: единственное число, которое
 * вообще можно назвать, это счётчик расшифрованных конвертов.
 */
import { Link } from 'react-router-dom';

import type { Phase2Status } from '../../hooks/usePhaseTwo';
import type { PublishAggregateResponse } from '../../types';

export interface PhaseTwoPanelProps {
  lobbyId: number;
  status: Phase2Status;
  /** Расшифровано конвертов из `total`. */
  done: number;
  total: number;
  error: string | null;
  /** 409: слот уже опубликовал свою сумму столбца. */
  conflict: boolean;
  published: PublishAggregateResponse | null;
  /** Сколько конвертов ушло на сервер в фазе 1. */
  envelopes: number;
  onRetry: () => void;
}

function PublishedCard({
  lobbyId,
  published,
  conflict,
  envelopes,
}: {
  lobbyId: number;
  published: PublishAggregateResponse | null;
  conflict: boolean;
  envelopes: number;
}): JSX.Element {
  const completed = published?.completed === true;
  const count = published?.published_count ?? 0;
  const required = published?.required ?? 0;

  return (
    <section className="card stack" aria-labelledby="phase-two-done-title">
      <div className="card__head stack stack--tight">
        <span className="caps">этап 2 · сумма</span>
        <h2 id="phase-two-done-title" style={{ fontSize: 'var(--t-lg)' }}>
          {conflict ? 'Сумма столбца уже опубликована' : 'Сумма столбца опубликована'}
        </h2>
      </div>

      <p className="hint">
        В фазе 1 на сервер ушло конвертов: <strong>{envelopes}</strong>. В фазе 2 они
        расшифрованы и сложены в сумму столбца слота{' '}
        <span className="mono">{published?.slot_index ?? '—'}</span>. Ваша доля в оценке
        каждой альтернативы ушла на сервер вместе с остальными, поэтому её нельзя
        выделить обратно — ни вам, ни владельцу.
      </p>

      <p className="hint">
        {conflict
          ? 'Сервер ответил «уже опубликовано»: этот слот отправлял сумму раньше — например, после повторного открытия страницы. Повторная отправка не нужна и была бы отклонена.'
          : `Опубликовано ${count} из ${required} сумм столбцов. Сессия завершится, когда опубликуют все.`}
      </p>

      <div className="btn-row">
        {completed ? (
          <Link className="btn btn--primary" to={`/lobbies/${lobbyId}/results`}>
            Итоги сессии
          </Link>
        ) : null}
        <Link className="btn btn--ghost" to={`/lobbies/${lobbyId}`}>
          К лобби
        </Link>
      </div>
    </section>
  );
}

export function PhaseTwoPanel(props: PhaseTwoPanelProps): JSX.Element {
  const { lobbyId, status, done, total, error, conflict, published, envelopes, onRetry } = props;

  if (conflict || status === 'published') {
    return (
      <PublishedCard
        lobbyId={lobbyId}
        published={published}
        conflict={conflict}
        envelopes={envelopes}
      />
    );
  }

  if (status === 'failed') {
    return (
      <section className="card stack" aria-labelledby="phase-two-failed-title">
        <div className="card__head stack stack--tight">
          <span className="caps">этап 2 · сумма</span>
          <h2 id="phase-two-failed-title" style={{ fontSize: 'var(--t-lg)' }}>
            Не удалось завершить вторую фазу
          </h2>
        </div>

        <p className="hint">
          Барьер уже пройден, доли заморожены, поэтому состояние не изменится само:
          нужно повторить попытку. Публикация суммы столбца безопасна для повтора —
          сервер складывает её сам, а приватный ключ не покидал вкладку.
        </p>

        {error !== null ? (
          <p className="note note--danger" role="alert">
            {error}
          </p>
        ) : null}

        <div className="btn-row">
          <button type="button" className="btn btn--primary" onClick={onRetry}>
            Повторить
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="card stack" aria-labelledby="phase-two-work-title">
      <div className="card__head stack stack--tight">
        <span className="caps">этап 2 · сумма</span>
        <h2 id="phase-two-work-title" style={{ fontSize: 'var(--t-lg)' }}>
          Расшифровываем вашу колонку
        </h2>
      </div>

      <p className="hint">
        Все доли заморожены. Сейчас расшифровываются адресованные вашему слоту
        конверты и складываются в сумму столбца; затем она уйдёт на сервер
        открытым текстом — и по ней нельзя восстановить оценку ни одного эксперта.
      </p>

      <div className="stack stack--tight">
        <div className="lobby-card__foot">
          <span className="num small">
            {total > 0 ? `${done} / ${total}` : '…'}
          </span>
          <div className={`meter${total > 0 && done >= total ? ' meter--done' : ''}`}>
            <div
              className="meter__fill"
              style={{ width: `${total > 0 ? Math.round((done / total) * 100) : 0}%` }}
            />
          </div>
        </div>
        <p className="hint">
          {total > 0
            ? `Обработано ${done} из ${total} конвертов.`
            : 'Ждём барьер и первый ответ сервера.'}
        </p>
      </div>
    </section>
  );
}
