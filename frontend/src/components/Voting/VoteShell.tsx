/**
 * §5.3 — живой маршрут `/lobbies/{id}/vote`: состояние и переходы голосования.
 *
 * Здесь только состояние и переходы; какой экран показывать, решает `VoteStages`,
 * а этап для индикатора — `resolveStage` (оба читают одни и те же признаки, так
 * что индикатор и тело расходиться не могут).
 *
 *   этап 1 `phase1`     замаскировать оценки (попарные маски) и отправить строку;
 *   этап 2 `submitted`  строка принята, ждём остальных и итога;
 *   этап 3 `done`       сессия завершена, доступны результаты.
 *
 * Второй фазы нет: эксперт отправляет ровно одну замаскированную строку и может
 * закрыть вкладку сразу. Исходная оценка не покидает браузер ни в каком виде —
 * наружу уходит `y_i`, сумма которого по всем слотам равна сумме голосов.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { ApiError, describeError } from '../../api/client';
import { submitShares } from '../../api/voting';
import { useElapsedSeconds } from '../../hooks/useElapsedSeconds';
import { useEpochTrigger } from '../../hooks/useEpochTrigger';
import { usePeers } from '../../hooks/usePeers';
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
   * Черновик уже принят и лежит на диске — то есть оценка сделана, а отправить её
   * пока нельзя: не у всех участников опубликованы ключи.
   *
   * Это и есть «не ждать, пока все зайдут»: выбор делается сразу, а маски
   * досчитываются сами, когда состав закроется.
   */
  const [draftSaved, setDraftSaved] = useState(false);
  /** Диск ещё не спросили: без этого ответа ранний рендер показал бы пустую форму. */
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [sealing, setSealing] = useState(false);
  const [phaseOneError, setPhaseOneError] = useState<string | null>(null);
  /** null, пока сервер не подтвердил приём строки. */
  const [uploadedAt, setUploadedAt] = useState<number | null>(null);
  /** Сервер ответил «завершено» прямо на отправку — не ждём WS. */
  const [completedLocally, setCompletedLocally] = useState(false);
  /** Строгая защита от двойного клика: состояние обновляется позже рендера. */
  const sending = useRef(false);
  /** Проверка «долетела ли строка» выполняется один раз за монтирование. */
  const probed = useRef(false);
  /** Подъём запечатанной строки с диска — один раз за монтирование. */
  const restored = useRef(false);

  // WS несёт только сигналы: `peers_updated` → перечитать справочник ключей.
  useEpochTrigger(live.peersEpoch, peers.reload);

  const elapsedSeconds = useElapsedSeconds(uploadedAt);

  const submittedCount = live.submittedCount ?? lobby.submitted_count;
  const required = live.required ?? lobby.experts_required;
  const completed =
    live.completed ||
    lobby.status === 'completed' ||
    completedLocally ||
    (required > 0 && submittedCount >= required);

  const stage = resolveStage({
    sealed: sealed !== null,
    uploaded: uploadedAt !== null,
    completed,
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

  /** null, если ключи ещё не собраны: маски выводить пока не из чего. */
  async function sealNow(): Promise<SealedVote | null> {
    const { mySlot, privateKey, peers: roster, allPublicKeys, ready } = peers;
    if (!ready || mySlot === null || privateKey === null) return null;
    // Сборка идёт через `sealOnce` — единое на слот. Он же дожидается записи строки
    // на диск **до** POST: сорванную отправку придётся повторить, а пересборка
    // дала бы другие маски, и сумма по слотам разошлась бы молча. Заодно это
    // исключает гонку с фоновым дозавершителем, который мог собрать ту же лобби в
    // другой вкладке.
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
      const response = await submitShares(lobbyId, phaseOneBody(sealedVote, withTies));
      setUploadedAt(Date.now());
      if (response.status === 'completed') setCompletedLocally(true);
      // Оценка больше не «черновик», а принятая запись: удаляем, чтобы вернувшийся
      // по ссылке эксперт не увидел старую форму вместо непередаваемого статуса.
      await useExpertSession.getState().dropDraft(lobbyId);
      setDraftSaved(false);
    } catch (cause: unknown) {
      // 409 — не поломка: сервер уже держит ровно эту строку (сорванная отправка,
      // возврат на страницу после ухода в лобби). Повтор идёт теми же байтами,
      // поэтому набор на сервере от неё не меняется — отправка считается выполненной.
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
   * Ключи уже собраны — маскируем и отправляем, как раньше. Ключей ещё нет —
   * ранее здесь пришлось бы отказать и заставить человека ждать всех. Теперь
   * черновик уходит на диск, а маскирование и POST выполняются, как только состав
   * закроется, даже если человек уже ушёл.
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
   * восстановленный с диска черновик попадёт в состояние, и замаскировал бы пустой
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
   * Возврат на страницу голосования после отправки.
   *
   * Замаскированная строка переживает закрытие вкладки (лежит в IndexedDB), но в
   * состояние компонента её надо поднять заново — иначе непонятно, отправлять ли
   * её ещё раз. Факт приёма сервером восстанавливается идемпотентной отправкой
   * тех же байтов: 200 — «не долетело», 409 — «уже принято».
   */
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    void useExpertSession.getState().restoreSealed(lobbyId).then((stored) => {
      if (stored === undefined) return;
      if (uploadedAt === null) void submitPhaseOne();
    });
  }, [lobbyId]);

  /**
   * Возврат на страницу голосования при живой памяти вкладки: строка в состоянии,
   * а факт приёма сервером — нет. Он и устанавливается одной идемпотентной
   * отправкой тех же байтов. Без этой проверки показывать барьер было бы не на чем.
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
        sealed={sealed}
        draft={draft}
        draftSaved={draftSaved}
        draftLoaded={draftLoaded}
        uploaded={uploadedAt !== null}
        completed={completed}
        submittedCount={submittedCount}
        required={required}
        elapsedSeconds={elapsedSeconds}
        sealing={sealing}
        phaseOneError={phaseOneError}
        onDraft={handleDraft}
        onSubmit={() => void handleVote()}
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
