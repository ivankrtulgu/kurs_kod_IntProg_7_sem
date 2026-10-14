/**
 * §5.3 — выбор единственного показываемого экрана. Вынесен из `VoteShell`, где
 * остались только состояние и переходы, чтобы порядок экранов читался с одного
 * взгляда: порядок проверок ниже — это и есть порядок ветвления, и он совпадает
 * с порядком шагов в `PhaseTrack` (см. `resolveStage` в `phaseFlow.ts`).
 *
 * Важное следствие новой трактовки: **экран оценки показывается в первую очередь**
 * и не зависит от того, подключились ли все участники. Ожидание ключей вынесено
 * внутрь этого же экрана — отдельным экраном-«провалом», который заставляет
 * человека сидеть и ждать, оно больше не является.
 */

import type { UsePeers } from '../../hooks/usePeers';
import type { UsePhaseTwo } from '../../hooks/usePhaseTwo';
import type { UseWebSocket } from '../../hooks/useWebSocket';
import type { SealedVote } from '../../store/expertSession';
import type { LobbyDetail, VoteDraft } from '../../types';
import { BarrierWait } from './BarrierWait';
import { KeyLostNotice } from './KeyLostNotice';
import { PhaseOneForm } from './PhaseOneForm';
import { PhaseOneRetry } from './PhaseOneRetry';
import { PhaseTwoPanel } from './PhaseTwoPanel';

export interface VoteStagesProps {
  lobby: LobbyDetail;
  peers: UsePeers;
  live: UseWebSocket;
  phaseTwo: UsePhaseTwo;
  /** Запечатанный голос этой вкладки; `null` — фаза 1 ещё не начата. */
  sealed: SealedVote | null;
  draft: VoteDraft;
  /** Принятый черновик лежит на диске и ждёт комплектации ключей. */
  draftSaved: boolean;
  /** Диск уже спрошен: без этого ответа нельзя решать, показывать ли форму. */
  draftLoaded: boolean;
  /** null, пока сервер не подтвердил приём фазы 1. */
  uploaded: boolean;
  barrier: boolean;
  submittedCount: number;
  required: number;
  elapsedSeconds: number;
  sealing: boolean;
  phaseOneError: string | null;
  onDraft: (next: VoteDraft) => void;
  onSubmit: () => void;
  onRetryPhaseTwo: () => void;
  onForget: () => void;
}

/**
 * Экран для принятого, но ещё не ушедшего черновика.
 *
 * Показывается и тогда, когда состав ещё не закрылся (человек ушёл, а криптография
 * должна ещё дождаться ключей), и когда ключи уже добрались, но отправка в
 * прогрессе или не удалась. В обоих случаях семантика одна и та же: выбор сделан
 * и больше не требует от него никакого действия.
 */
function DraftSavedPanel({
  waiting,
  published,
  total,
  missing,
  busy,
  error,
  connected,
  onReload,
  onRetry,
}: {
  waiting: boolean;
  published: number;
  total: number;
  missing: readonly string[];
  busy: boolean;
  error: string | null;
  connected: boolean;
  onReload: () => void;
  onRetry: () => void;
}): JSX.Element {
  const ratio = total === 0 ? 0 : Math.round((published / total) * 100);
  const failed = !waiting && error !== null && !busy;

  return (
    <section className="card stack" aria-labelledby="draft-saved-title">
      <div className="card__head stack stack--tight">
        <span className="caps">шаг 1 · оценка</span>
        <h2 id="draft-saved-title" style={{ fontSize: 'var(--t-lg)' }}>
          {failed ? 'Не получилось отправить' : waiting ? 'Оценка сохранена' : 'Отправляем оценку'}
        </h2>
      </div>

      <p className="hint">
        {waiting ? (
          <>
            Ваша оценка сохранена и уйдёт <strong>автоматически</strong>, как только все
            участники подключатся. Досиживать на этой странице не нужно — можно закрыть её и
            вернуться, когда потребуются результаты.
          </>
        ) : (
          <>
            Все участники на месте — оценка уходит на сервер прямо сейчас. Страницу можно
            оставить открытой: после отправки останется только дождаться итогов.
          </>
        )}
      </p>

      {waiting ? (
        <div className="stack stack--tight">
          <div className="lobby-card__foot">
            <span className="num small">
              {published} / {total}
            </span>
            <div className="meter">
              <div className="meter__fill" style={{ width: `${ratio}%` }} />
            </div>
          </div>
          {missing.length > 0 ? (
            <p className="hint">Ждём: {missing.join(', ')}</p>
          ) : null}
        </div>
      ) : null}

      {error !== null ? (
        <p className="hint" role="alert" style={{ color: 'var(--danger)' }}>
          {error}
        </p>
      ) : null}

      {!connected && waiting ? (
        <p className="hint">
          Обновления сейчас приходят не сразу, список может отставать на несколько секунд.
        </p>
      ) : null}

      <div className="btn-row">
        {failed ? (
          <button type="button" className="btn btn--primary" onClick={onRetry}>
            Попробовать ещё раз
          </button>
        ) : null}
        <button type="button" className="btn btn--ghost" onClick={onReload} disabled={busy}>
          Обновить список
        </button>
        {busy ? <span className="hint">загружаем…</span> : null}
      </div>
    </section>
  );
}

export function VoteStages(props: VoteStagesProps): JSX.Element {
  const {
    lobby,
    peers,
    live,
    phaseTwo,
    sealed,
    draft,
    draftSaved,
    draftLoaded,
    uploaded,
    barrier,
    submittedCount,
    required,
    elapsedSeconds,
    sealing,
    phaseOneError,
    onDraft,
    onSubmit,
    onRetryPhaseTwo,
    onForget,
  } = props;

  if (peers.error !== null) {
    return (
      <p className="note note--danger" role="alert">
        {peers.error} Обновите страницу и попробуйте ещё раз.
      </p>
    );
  }

  // Расхождение ключей — до формы: новый ключ здесь опубликовать нельзя, иначе
  // исчезли бы конверты, ушедшие под прежним, поэтому и предлагать ввод нельзя.
  if (peers.keyConflict) {
    return (
      <KeyLostNotice
        hasVoted={lobby.has_voted || sealed !== null}
        onForget={onForget}
      />
    );
  }

  // Диск ещё не спрашивали: рисовать форму рано, иначе её собственная инициализация
  // затрёт восстановленный через секунду черновик.
  if (!draftLoaded) {
    return (
      <section className="card stack">
        <p className="hint">Проверяем сохранённую оценку…</p>
      </section>
    );
  }

  if (sealed === null) {
    if (draftSaved) {
      const missingNames = peers.missing.map((peer) => peer.username);
      const total = peers.peers.length;
      return (
        <DraftSavedPanel
          waiting={missingNames.length > 0}
          published={total - missingNames.length}
          total={total}
          missing={missingNames}
          busy={sealing}
          error={phaseOneError}
          connected={live.connected}
          onReload={peers.reload}
          onRetry={onSubmit}
        />
      );
    }

    const missingNames = peers.missing.map((peer) => peer.username);
    const total = peers.peers.length;
    return (
      <PhaseOneForm
        lobby={lobby}
        draft={draft}
        onDraft={onDraft}
        onSubmit={onSubmit}
        busy={sealing}
        error={phaseOneError}
        waitingFor={missingNames}
        total={total}
        published={total - missingNames.length}
      />
    );
  }

  if (!uploaded) {
    return <PhaseOneRetry error={phaseOneError} busy={sealing} onRetry={onSubmit} />;
  }

  if (!barrier) {
    return (
      <BarrierWait
        submitted={submittedCount}
        required={required}
        connected={live.connected}
        attempts={live.attempts}
        elapsedSeconds={elapsedSeconds}
        onReconnect={live.reconnectNow}
      />
    );
  }

  return (
    <PhaseTwoPanel
      lobbyId={lobby.id}
      status={phaseTwo.status}
      done={phaseTwo.done}
      total={phaseTwo.total}
      error={phaseTwo.error}
      conflict={phaseTwo.conflict}
      published={phaseTwo.published}
      envelopes={sealed.blobs.length + sealed.tBlobs.length}
      onRetry={onRetryPhaseTwo}
    />
  );
}
