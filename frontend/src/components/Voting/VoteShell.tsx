/**
 * §5.3 — живой маршрут `/lobbies/{id}/vote`: композиция двухфазного протокола.
 *
 * Здесь только состояние и переходы; какой экран показывать, решает `VoteStages`,
 * а этап для индикатора — `resolveStage` (оба читают одни и те же признаки, так
 * что индикатор и тело расходиться не могут).
 *
 *   этап 0 `peers`   все N слотов опубликовали открытый ключ (иначе соль
 *                    шифрования не определена, и конверт, сделанный под
 *                    неполный набор ключей, не расшифруется никогда);
 *   этап 1 `phase1`  запечатывание: целые ранги → доли по слотам → ECDH+AES-GCM;
 *   барьер           фаза 1 ушла, но `A_k` считать рано: состав слотов может ещё
 *                    измениться, и тогда мой набор конвертов окажется бесполезен;
 *   этап 2 `phase2`  инбокс расшифрован, сумма столбца опубликована.
 *
 * Исходная оценка не покидает браузер ни в каком виде: наружу уходят только
 * шифротексты, а в фазе 2 — сумма столбца `A_k`, из которой оценку эксперта
 * выделить нельзя.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { ApiError, describeError } from '../../api/client';
import { submitShares } from '../../api/voting';
import { useElapsedSeconds } from '../../hooks/useElapsedSeconds';
import { useEpochTrigger } from '../../hooks/useEpochTrigger';
import { usePeers } from '../../hooks/usePeers';
import { usePhaseTwo } from '../../hooks/usePhaseTwo';
import { useWebSocket } from '../../hooks/useWebSocket';
import { useAuthStore } from '../../store/auth';
import { useExpertSession, type SealedVote } from '../../store/expertSession';
import type { LobbyDetail, VoteDraft } from '../../types';
import { phaseOneBody, resolveStage } from './phaseFlow';
import { PhaseTrack } from './PhaseTrack';
import { sealVote } from './sealVote';
import { VoteHeader } from './VoteHeader';
import { VoteStages } from './VoteStages';

const EMPTY_DRAFT: VoteDraft = { values: [], complete: false };

export function VoteShell({ lobby }: { lobby: LobbyDetail }): JSX.Element {
  const navigate = useNavigate();
  const lobbyId = lobby.id;
  const token = useAuthStore((state) => state.token);
  const withTies = lobby.voting_type === 'ranking_with_ties';

  const live = useWebSocket(lobbyId, token);
  const peers = usePeers(lobbyId, true);
  const sealed = useExpertSession((state) => state.sealed[lobbyId] ?? null);

  const [draft, setDraft] = useState<VoteDraft>(EMPTY_DRAFT);
  /**
   * Черновик уже принят и лежит на диске — то есть ранжирование сделано, а
   * отправить его пока нельзя: не у всех участников опубликованы ключи.
   *
   * Это и есть «не ждать, пока все зайдут»: выбор делается сразу, а криптография
   * догоняет сама, когда состав закроется.
   */
  const [draftSaved, setDraftSaved] = useState(false);
  /** Диск ещё не спросили: без этого ответа ранний рендер показал бы пустую форму. */
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [sealing, setSealing] = useState(false);
  const [phaseOneError, setPhaseOneError] = useState<string | null>(null);
  /** null, пока сервер не подтвердил приём фазы 1. */
  const [uploadedAt, setUploadedAt] = useState<number | null>(null);
  /** Строгая защита от двойного клика: состояние обновляется позже рендера. */
  const sending = useRef(false);
  /** Проверка «долетела ли фаза 1» выполняется один раз за монтирование. */
  const probed = useRef(false);

  // WS несёт только сигналы: `peers_updated` → перечитать справочник ключей,
  // `shares_locked` → перестать ждать и читать инбокс.
  useEpochTrigger(live.peersEpoch, peers.reload);

  const phaseTwo = usePhaseTwo({
    lobbyId,
    sealed,
    privateKey: peers.privateKey,
    peers: peers.peers,
    allPublicKeys: peers.allPublicKeys,
    lockedByEvent: live.locked,
  });
  useEpochTrigger(live.lockedEpoch, phaseTwo.retry);

  const elapsedSeconds = useElapsedSeconds(uploadedAt);

  const submittedCount = live.submittedCount ?? lobby.submitted_count;
  const required = live.required ?? lobby.experts_required;
  const finished = phaseTwo.status === 'published' || phaseTwo.conflict;
  // Барьер засчитан и по счётчикам, и по самой фазе 2: она переходит в `working`
  // лишь после того, как инбокс ответил `locked`, поэтому при молчащем WS барьер
  // всё равно будет замечен.
  const barrier =
    live.locked ||
    phaseTwo.status === 'working' ||
    finished ||
    submittedCount >= lobby.experts_required;

  const stage = resolveStage({
    sealed: sealed !== null,
    uploaded: uploadedAt !== null,
    barrier,
    finished,
  });

  const handleDraft = useCallback((next: VoteDraft) => setDraft(next), []);

  /**
   * Правки в уже принятом черновике обязаны доехать до диска.
   *
   * Без этой строки человек мог править оценку после «сохранить», уйти — и все
   * изменения остались бы в памяти умершей вкладки: на диске жила бы первая
   * версия, а форма показала бы другую.
   */
  useEffect(() => {
    if (!draftLoaded || !draftSaved || !draft.complete) return;
    void useExpertSession.getState().rememberDraft(lobbyId, draft);
  }, [draftLoaded, draftSaved, draft, lobbyId]);

  /** null, если ключи ещё не собраны: шифровать пока нечем. */
  async function sealNow(): Promise<SealedVote | null> {
    const { mySlot, privateKey, peers: roster, allPublicKeys, ready } = peers;
    if (!ready || mySlot === null || privateKey === null) return null;
    // Запечатывание идёт через `sealOnce` — единое на слот. Он же дожидается
    // записи доли на диск **до** POST: сорванную отправку придётся повторить, а
    // перезапечатывание дало бы другое разбиение секрета, и мой `A_k` сложился бы
    // из долей разных разбиений. Заодно это исключает гонку с фоновым
    // дозавершителем, который мог запечатать ту же лобби в другой вкладке.
    return useExpertSession.getState().sealOnce(lobbyId, async () => {
      const built = await sealVote({
        draft,
        withTies,
        mySlot,
        peers: roster,
        allPublicKeys,
        privateKey,
      });
      return built.sealed;
    });
  }

  async function submitPhaseOne(): Promise<void> {
    if (sending.current) return;
    sending.current = true;
    setSealing(true);
    setPhaseOneError(null);
    try {
      const remembered = useExpertSession.getState().peekSealed(lobbyId);
      const sealedVote = remembered === undefined ? await sealNow() : remembered;
      if (sealedVote === null) return;
      await submitShares(lobbyId, phaseOneBody(sealedVote, withTies));
      setUploadedAt(Date.now());
      // Оценка больше не «черновик», а принятая запись: удаляем, чтобы вернувшийся
      // по ссылке эксперт не увидел старую форму вместо непередаваемого статуса.
      await useExpertSession.getState().dropDraft(lobbyId);
      setDraftSaved(false);
    } catch (cause: unknown) {
      // 409 — не поломка: сервер уже держит ровно эти конверты (сорванная
      // отправка, возврат на страницу после ухода в лобби). Отправка идёт теми же
      // байтами, поэтому набор на сервере от неё не меняется — фаза 1
      // считается выполненной.
      if (cause instanceof ApiError && cause.status === 409) {
        setUploadedAt(Date.now());
        await useExpertSession.getState().dropDraft(lobbyId);
        setDraftSaved(false);
        return;
      }
      setPhaseOneError(describeError(cause));
    } finally {
      sending.current = false;
      setSealing(false);
    }
  }

  /**
   * Отправка оценки — два разных действия, в зависимости от того, закрылся ли
   * состав.
   *
   * Ключи уже собраны — запечатываем и отправляем, как раньше. Ключей ещё нет —
   * раньше здесь пришлось бы отказать и заставить человека ждать всех. Теперь
   * черновик уходит на диск, а криптография догоняет сама: запечатывание и POST
   * выполняются, как только состав закроется, даже если человек уже ушёл.
   */
  async function handleVote(): Promise<void> {
    if (peers.ready) {
      await submitPhaseOne();
      return;
    }
    await useExpertSession.getState().rememberDraft(lobbyId, draft);
    setDraftSaved(true);
  }

  /**
   * Состав закрылся — пора досчитать черновик, который оставили, когда ещё не все
   * были в лобби.
   *
   * Это единственный шаг, после которого «зайти раз, проголосовать, выйти»
   * заканчивается результатом у организатора: ключи добрались уже после ухода,
   * и участие человека в отправке больше не требуется.
   *
   * `draft` — в зависимостях намеренно: без него эффект сработал бы до того, как
   * восстановленный с диска черновик попадёт в состояние, и запечатал бы пустой
   * вектор.
   */
  useEffect(() => {
    if (!peers.ready || sealed !== null || uploadedAt !== null) return;
    if (!draft.complete) return;
    if (useExpertSession.getState().peekDraft(lobbyId) === undefined) return;
    void submitPhaseOne();
  }, [peers.ready, sealed, uploadedAt, draft, lobbyId]);

  /**
   * Подъём черновика с диска при входе на страницу.
   *
   * `draftLoaded` ставится и при отсутствии записи: без этого страница ждала бы
   * черновика, которого не существовало вовсе, и форма не появилась бы вообще.
   */
  useEffect(() => {
    let alive = true;
    void useExpertSession.getState().restoreDraft(lobbyId).then((stored) => {
      if (!alive) return;
      if (stored !== undefined && stored.complete) {
        setDraft(stored);
        setDraftSaved(true);
      }
      setDraftLoaded(true);
    });
    return () => {
      alive = false;
    };
  }, [lobbyId]);

  /**
 * * Возврат на страницу голосования после отправки фазы 1.
   *
   * Запечатанная доля теперь переживает закрытие вкладки (лежит в IndexedDB), но
   * в состояние компонента её надо поднять заново — иначе фаза 2 не запустится и
   * лобби останется незавершённым при полном «3 / 3». Восстановление выполняется
   * один раз за монтирование, от этого и отсекает флаг.
   */
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    void useExpertSession.getState().restoreSealed(lobbyId).then((stored) => {
      if (stored === undefined) return;
      // Факт приёма сервером восстанавливается идемпотентной отправкой тех же
      // байтов: 200 — «не долетело», 409 — «уже принято».
      if (uploadedAt === null) void submitPhaseOne();
    });
  }, [lobbyId]);

  /**
   * Возврат на страницу голосования после отправки фазы 1: запечатанный голос
   * живёт в памяти вкладки, а факт приёма сервером — нет. Он и устанавливается
   * одной идемпотентной отправкой тех же байтов: 200 значит «не долетело»,
   * 409 — «уже принято». Без этой проверки показывать барьер было бы не на чем.
   */
  useEffect(() => {
    if (sealed === null || uploadedAt !== null || probed.current) return;
    probed.current = true;
    void submitPhaseOne();
    // `submitPhaseOne` пересоздаётся на каждом рендере, а запускать проверку
    // нужно ровно один раз за монтирование — от этого и отсекает `probed`.
  }, [sealed, uploadedAt]);

  const forgetSlot = useCallback(() => {
    useExpertSession.getState().forget(lobbyId);
  }, [lobbyId]);

  return (
    <form className="stack reveal" onSubmit={(event) => event.preventDefault()} noValidate>
      <VoteHeader lobby={lobby} />

      <PhaseTrack stage={stage} />

      <VoteStages
        lobby={lobby}
        peers={peers}
        live={live}
        phaseTwo={phaseTwo}
        sealed={sealed}
        draft={draft}
        draftSaved={draftSaved}
        draftLoaded={draftLoaded}
        uploaded={uploadedAt !== null}
        barrier={barrier}
        submittedCount={submittedCount}
        required={required}
        elapsedSeconds={elapsedSeconds}
        sealing={sealing}
        phaseOneError={phaseOneError}
        onDraft={handleDraft}
        onSubmit={() => void handleVote()}
        onRetryPhaseTwo={phaseTwo.retry}
        onForget={forgetSlot}
      />

      <div className="row-between">
        <span className="hint">
          {sealed === null
            ? 'Отправить можно один раз: вернуть оценку не получится.'
            : 'Оценка уже отправлена — вернуться к ней нельзя.'}
        </span>
        <button
          type="button"
          className="btn"
          onClick={() => navigate(`/lobbies/${lobby.id}`)}
          disabled={sealing}
        >
          К лобби
        </button>
      </div>
    </form>
  );
}
