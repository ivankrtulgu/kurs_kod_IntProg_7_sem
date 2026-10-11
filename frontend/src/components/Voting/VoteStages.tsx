/**
 * §5.3 — выбор единственного показываемого экрана. Вынесен из `VoteShell`, где
 * остались только состояние и переходы, чтобы порядок экранов читался с одного
 * взгляда: порядок проверок ниже — это и есть порядок ветвления, и он совпадает
 * с порядком шагов в `PhaseTrack` (см. `resolveStage` в `phaseFlow.ts`).
 */

import type { UsePeers } from '../../hooks/usePeers';
import type { UsePhaseTwo } from '../../hooks/usePhaseTwo';
import type { UseWebSocket } from '../../hooks/useWebSocket';
import type { SealedVote } from '../../store/expertSession';
import type { LobbyDetail, VoteDraft } from '../../types';
import { BarrierWait } from './BarrierWait';
import { KeyLostNotice } from './KeyLostNotice';
import { PeerGate } from './PeerGate';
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

export function VoteStages(props: VoteStagesProps): JSX.Element {
  const {
    lobby,
    peers,
    live,
    phaseTwo,
    sealed,
    draft,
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

  // Не список значений, а имя слота поимённо: расхождение ключей показываем
  // эксперту как «ваш слот», иначе сообщение про чужой ключ нечитаемо.
  const slotName =
    peers.peers.find((peer) => peer.slotIndex === peers.mySlot)?.username ?? '—';

  if (peers.error !== null) {
    return (
      <p className="note note--danger" role="alert">
        {peers.error} Обновите страницу: без списка слотов и их ключей оценку зашифровать
        нечем.
      </p>
    );
  }

  // Расхождение ключей — до формы: новый ключ здесь опубликовать нельзя, иначе
  // исчезли бы конверты, ушедшие под прежним, поэтому и предлагать ввод нельзя.
  if (peers.keyConflict) {
    return (
      <KeyLostNotice
        username={slotName}
        hasVoted={lobby.has_voted || sealed !== null}
        onForget={onForget}
      />
    );
  }

  if (!peers.ready) {
    return (
      <PeerGate
        missing={peers.missing}
        peers={peers.peers}
        busy={peers.busy}
        connected={live.connected}
        onReload={peers.reload}
      />
    );
  }

  if (sealed === null) {
    return (
      <PhaseOneForm
        lobby={lobby}
        draft={draft}
        onDraft={onDraft}
        onSubmit={onSubmit}
        busy={sealing}
        error={phaseOneError}
      />
    );
  }

  if (!uploaded) {
    return (
      <PhaseOneRetry error={phaseOneError} busy={sealing} onRetry={onSubmit} />
    );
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
