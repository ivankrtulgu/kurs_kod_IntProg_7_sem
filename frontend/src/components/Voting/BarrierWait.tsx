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
        <span className="caps">барьер</span>
        <h2 id="barrier-title" style={{ fontSize: 'var(--t-lg)' }}>
          Ждём остальных экспертов
        </h2>
      </div>

      <p className="hint">
        Ваши доли отправлены и зашифрованы. Вторая фаза начнётся автоматически, как
        только все {required} отправят свои: тогда доли замораживаются, и каждый
        эксперт сможет расшифровать свою колонку. Своё закрытое значение вы сейчас
        не увидите — увидят его только другие, и то в виде суммы.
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
          вернулся, сессия не завершится: недостающие доли никто не сможет зашифровать.
        </p>
      ) : null}

      <div className="btn-row">
        <span className={`badge${connected ? ' badge--ok' : ' badge--warn'}`}>
          {connected ? 'канал подключён' : 'канал не подключён'}
        </span>
        {!connected ? (
          <>
            <span className="hint">
              {attempts > 0 ? `переподключений: ${attempts}` : 'ожидание соединения'}
            </span>
            <button type="button" className="btn btn--ghost" onClick={onReconnect}>
              Переподключить сейчас
            </button>
          </>
        ) : null}
        <span className="hint">пока канал молчит, состояние обновляется опросом</span>
      </div>
    </section>
  );
}
