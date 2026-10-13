/**
 * Ожидание барьера: фаза 1 отправлена, но `A_k` считать рано.
 *
 * До тех пор пока не все N экспертов отправили доли, чужой слот может ещё
 * изменить состав участников — и тогда мой набор зашифрованных конвертов окажется
 * бесполезен. Поэтому здесь честно показано, что происходит, и сколько ещё ждать,
 * а не просто крутится спиннер.
 *
 * Отдельно проговаривается случай «барьер не наступит никогда»: если кто-то из
 * экспертов не вернётся, сессия не завершится, и это должно быть сказано словами,
 * а не оставлено на догадки.
 */

const STALL_AFTER_SECONDS = 90;

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} мин` : `${minutes} мин ${rest} с`;
}

export function BarrierWait({
  submitted,
  required,
  connected,
  attempts,
  elapsedSeconds,
  onReconnect,
}: {
  submitted: number;
  required: number;
  connected: boolean;
  attempts: number;
  elapsedSeconds: number;
  onReconnect: () => void;
}): JSX.Element {
  const ratio = required === 0 ? 1 : Math.min(submitted / required, 1);
  const stalled = elapsedSeconds >= STALL_AFTER_SECONDS;
  const left = Math.max(required - submitted, 0);

  return (
    <section className="card stack" aria-labelledby="barrier-title">
      <div className="card__head stack stack--tight">
        <span className="caps">ждём остальных</span>
        <h2 id="barrier-title" style={{ fontSize: 'var(--t-lg)' }}>
          Ваша оценка принята
        </h2>
      </div>

      <p className="hint">
        Голосование начнётся, как только ответят все {required} экспертов. Пока
        никто не видит вашу оценку и не увидит её.
      </p>

      <div className="stack stack--tight">
        <div className="lobby-card__foot">
          <span className="num small">
            {submitted} / {required}
          </span>
          <div className={`meter${ratio >= 1 ? ' meter--done' : ''}`}>
            <div className="meter__fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
          </div>
        </div>
        <p className="hint">
          Осталось отправить: <strong>{left}</strong>. Прошло {formatElapsed(elapsedSeconds)} с
          момента отправки.
        </p>
      </div>

      {stalled ? (
        <p className="hint" role="status" style={{ color: 'var(--warn)' }}>
          Ждём уже больше {STALL_AFTER_SECONDS} секунд. Если кто-то из экспертов не
          ответил, голосование не завершится — попросите их открыть присланную ссылку.
        </p>
      ) : null}

      <div className="btn-row">
        <span className={`badge${connected ? ' badge--ok' : ' badge--warn'}`}>
          {connected ? 'обновления включены' : 'обновления не подключены'}
        </span>
        {!connected ? (
          <>
            <span className="hint">
              {attempts > 0 ? `попыток подключиться: ${attempts}` : 'пробуем подключиться'}
            </span>
            <button type="button" className="btn btn--ghost" onClick={onReconnect}>
              Попробовать снова
            </button>
          </>
        ) : null}
        {!connected ? (
          <span className="hint">пока обновления не приходят, данные сверяем сами</span>
        ) : null}
      </div>
    </section>
  );
}
