/**
 * `finishLobbyForAccount` — дожатие за аккаунт, который сейчас НЕ активен.
 *
 * Это сердце мульти-аккаунтного дозавершения и причина, ради которой затевался
 * весь модуль: эксперт, проголосовавший тремя аккаунтами подряд в одной вкладке,
 * оставляет три черновика под тремя `userId`, а вошёл в итоге последним. Раньше
 * фон обслуживал только текущего — лобби застревало на «1 / 3».
 *
 * Тесты держат две вещи, которые легко сломать незаметно:
 *
 *   1. **Токен именно того аккаунта** уходит в каждый запрос: сервер кладёт строку
 *      в слот того, кем аутентифицирован POST. Не тот токен — строка в чужом слоте.
 *   2. **Единое запечатывание** (`relaySealing`): два одновременных прохода (таймер
 *      и возврат вкладки) обязаны уйти ОДНИМИ масками, иначе суммы по слотам
 *      разъедутся молча.
 *
 * IndexedDB здесь не нужна и недоступна (среда `node`): модуль хранилища подменён
 * моками, поэтому тест проверяет только маршрутизацию и контракт запросов.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readSealedForUser: vi.fn(),
  readDraftForUser: vi.fn(),
  readKeyForUser: vi.fn(),
  writeSealedForUser: vi.fn(),
  deleteDraftForUser: vi.fn(),
  getLobby: vi.fn(),
  fetchPeerList: vi.fn(),
  publishPeerKey: vi.fn(),
  submitShares: vi.fn(),
  sealVote: vi.fn(),
  deriveSessionKeys: vi.fn(),
}));

vi.mock('../../store/expertSession', () => ({
  // Значение никогда не вызывается в relay-пути, но модуль его импортирует.
  useExpertSession: { getState: () => ({}) },
  readSealedForUser: mocks.readSealedForUser,
  readDraftForUser: mocks.readDraftForUser,
  readKeyForUser: mocks.readKeyForUser,
  writeSealedForUser: mocks.writeSealedForUser,
  deleteDraftForUser: mocks.deleteDraftForUser,
  recordKeyFor: (userId: number, lobbyId: number) => `${String(userId)}:${String(lobbyId)}`,
}));

vi.mock('../../api/lobbies', () => ({ getLobby: mocks.getLobby }));
vi.mock('../../api/voting', () => ({
  fetchPeerList: mocks.fetchPeerList,
  publishPeerKey: mocks.publishPeerKey,
  submitShares: mocks.submitShares,
}));

// `usePeers` тянет сеть и IndexedDB в других хуках; здесь нужны только два чистых
// хелпера, поэтому подменяем модуль целиком.
vi.mock('../../hooks/usePeers', () => ({
  toPeerSlot: (slot: PeerSlotInfo) => ({
    slotIndex: slot.slot_index,
    publicKey: slot.public_key,
    username: slot.username,
  }),
  withOwnKey: (
    list: PeerList,
    mySlot: number,
    publicKey: string,
  ): PeerList => ({
    ...list,
    slots: list.slots.map((slot) =>
      slot.slot_index === mySlot ? { ...slot, public_key: publicKey } : slot,
    ),
  }),
}));

vi.mock('../../smpc/voteContext', () => ({ deriveSessionKeys: mocks.deriveSessionKeys }));
vi.mock('./sealVote', () => ({ sealVote: mocks.sealVote }));

import { ApiError } from '../../api/client';
import type { ExpertKey, SealedVote } from '../../store/expertSession';
import type { LobbyDetail, PeerList, PeerSlotInfo, VoteDraft } from '../../types';
import { finishLobbyForAccount } from './finishLobby';

const USER = 7;
const LOBBY = 100;
const TOKEN = 'token-for-user-7';

function fakeSealed(): SealedVote {
  return {
    mySlot: 0,
    maskedValues: [11, 22],
    maskedTie: null,
    maskedRanks: null,
    alternatives: 2,
  };
}

function fakeKey(): ExpertKey {
  return { publicKey: 'PUB-ME', privateKey: {} as CryptoKey };
}

function fakeDraft(): VoteDraft {
  return { values: [1, 2], complete: true };
}

function fakeLobby(): LobbyDetail {
  return {
    voting_type: 'ranking',
    alternatives: ['A', 'B'],
    status: 'active',
  } as unknown as LobbyDetail;
}

function fakePeers(overrides: Partial<PeerList> = {}): PeerList {
  return {
    experts_required: 3,
    my_slot: 0,
    slots: [
      { slot_index: 0, user_id: 1, username: 'a', public_key: 'PUB-ME' },
      { slot_index: 1, user_id: 2, username: 'b', public_key: 'PUB-B' },
      { slot_index: 2, user_id: 3, username: 'c', public_key: 'PUB-C' },
    ] satisfies PeerSlotInfo[],
    roster_closed: true,
    roster_ready_count: 3,
    ...overrides,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deriveSessionKeys.mockResolvedValue({});
  mocks.sealVote.mockResolvedValue({ sealed: fakeSealed() });
  mocks.writeSealedForUser.mockResolvedValue(undefined);
  mocks.deleteDraftForUser.mockResolvedValue(undefined);
  mocks.submitShares.mockResolvedValue({ submitted: true });
});

describe('finishLobbyForAccount — исходы', () => {
  it('nothing, когда за аккаунтом не осталось ни строки, ни черновика', async () => {
    mocks.readSealedForUser.mockResolvedValue(undefined);
    mocks.readDraftForUser.mockResolvedValue(undefined);
    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('nothing');
    expect(mocks.getLobby).not.toHaveBeenCalled();
  });

  it('nothing, когда черновик неполный — нечего маскировать', async () => {
    mocks.readSealedForUser.mockResolvedValue(undefined);
    mocks.readDraftForUser.mockResolvedValue({ values: [], complete: false });
    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('nothing');
    expect(mocks.getLobby).not.toHaveBeenCalled();
  });

  it('waiting, пока хоть один слот не опубликовал ключ', async () => {
    mocks.readSealedForUser.mockResolvedValue(undefined);
    mocks.readDraftForUser.mockResolvedValue(fakeDraft());
    mocks.getLobby.mockResolvedValue(fakeLobby());
    mocks.readKeyForUser.mockResolvedValue(fakeKey());
    mocks.fetchPeerList.mockResolvedValue(
      fakePeers({
        roster_closed: false,
        roster_ready_count: 2,
        slots: [
          { slot_index: 0, user_id: 1, username: 'a', public_key: 'PUB-ME' },
          { slot_index: 1, user_id: 2, username: 'b', public_key: 'PUB-B' },
          { slot_index: 2, user_id: 3, username: 'c', public_key: null },
        ],
      }),
    );

    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('waiting');
    expect(mocks.sealVote).not.toHaveBeenCalled();
    expect(mocks.submitShares).not.toHaveBeenCalled();
  });

  it('submitted: маскирует черновик, пишет строку на диск, отправляет с токеном аккаунта', async () => {
    mocks.readSealedForUser.mockResolvedValue(undefined);
    mocks.readDraftForUser.mockResolvedValue(fakeDraft());
    mocks.getLobby.mockResolvedValue(fakeLobby());
    mocks.readKeyForUser.mockResolvedValue(fakeKey());
    mocks.fetchPeerList.mockResolvedValue(fakePeers());

    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('submitted');

    expect(mocks.sealVote).toHaveBeenCalledTimes(1);
    // Строка записана под явным аккаунтом: переживёт закрытие вкладки.
    expect(mocks.writeSealedForUser).toHaveBeenCalledWith(USER, LOBBY, fakeSealed());
    expect(mocks.deleteDraftForUser).toHaveBeenCalledWith(USER, LOBBY);

    // Токен того самого аккаунта — иначе строка уедет в чужой слот.
    expect(mocks.getLobby).toHaveBeenCalledWith(LOBBY, { token: TOKEN });
    expect(mocks.fetchPeerList).toHaveBeenCalledWith(LOBBY, { auth: { token: TOKEN } });
    expect(mocks.submitShares).toHaveBeenCalledWith(
      LOBBY,
      { values: [11, 22], t_value: null, rank_values: null },
      { token: TOKEN },
    );
  });

  it('scores: тело несёт ранговый канал и поправку T_k, а не только оценки', async () => {
    mocks.readSealedForUser.mockResolvedValue(undefined);
    mocks.readDraftForUser.mockResolvedValue({ values: [9, 7, 8], complete: true });
    mocks.getLobby.mockResolvedValue({
      ...fakeLobby(),
      voting_type: 'scores',
    } as unknown as LobbyDetail);
    mocks.readKeyForUser.mockResolvedValue(fakeKey());
    mocks.fetchPeerList.mockResolvedValue(fakePeers());
    mocks.sealVote.mockResolvedValue({
      sealed: {
        mySlot: 0,
        maskedValues: [11, 22, 33],
        maskedTie: 6,
        maskedRanks: [44, 55, 66],
        alternatives: 3,
      },
    });

    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('submitted');

    // Ключевое отличие `scores` от `ranking`: без второго канала у сервера нет W,
    // поэтому тело обязано нести и `rank_values`, и `t_value`.
    expect(mocks.submitShares).toHaveBeenCalledWith(
      LOBBY,
      { values: [11, 22, 33], t_value: 6, rank_values: [44, 55, 66] },
      { token: TOKEN },
    );
  });

  it('готовая строка на диске отправляется повторно без повторного запечатывания', async () => {
    mocks.readSealedForUser.mockResolvedValue(fakeSealed());
    mocks.getLobby.mockResolvedValue(fakeLobby());
    mocks.readKeyForUser.mockResolvedValue(fakeKey());
    mocks.fetchPeerList.mockResolvedValue(fakePeers());

    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('submitted');

    expect(mocks.readDraftForUser).not.toHaveBeenCalled();
    expect(mocks.sealVote).not.toHaveBeenCalled();
    expect(mocks.submitShares).toHaveBeenCalledTimes(1);
  });

  it('conflict: чужой ключ в моём слоте и 409 при публикации', async () => {
    mocks.readSealedForUser.mockResolvedValue(fakeSealed());
    mocks.getLobby.mockResolvedValue(fakeLobby());
    mocks.readKeyForUser.mockResolvedValue(fakeKey());
    mocks.fetchPeerList.mockResolvedValue(
      fakePeers({
        slots: [
          { slot_index: 0, user_id: 1, username: 'a', public_key: 'SOMEONE-ELSE' },
          { slot_index: 1, user_id: 2, username: 'b', public_key: 'PUB-B' },
          { slot_index: 2, user_id: 3, username: 'c', public_key: 'PUB-C' },
        ],
      }),
    );
    mocks.publishPeerKey.mockRejectedValue(new ApiError(409, 'конфликт'));

    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('conflict');
    expect(mocks.submitShares).not.toHaveBeenCalled();
  });

  it('409 при отправке значит «уже принято» → submitted, черновик убран', async () => {
    mocks.readSealedForUser.mockResolvedValue(fakeSealed());
    mocks.getLobby.mockResolvedValue(fakeLobby());
    mocks.readKeyForUser.mockResolvedValue(fakeKey());
    mocks.fetchPeerList.mockResolvedValue(fakePeers());
    mocks.submitShares.mockRejectedValue(new ApiError(409, 'уже принято'));

    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('submitted');
    expect(mocks.deleteDraftForUser).toHaveBeenCalledWith(USER, LOBBY);
  });

  it('error при настоящем сетевом сбое отправки', async () => {
    mocks.readSealedForUser.mockResolvedValue(fakeSealed());
    mocks.getLobby.mockResolvedValue(fakeLobby());
    mocks.readKeyForUser.mockResolvedValue(fakeKey());
    mocks.fetchPeerList.mockResolvedValue(fakePeers());
    mocks.submitShares.mockRejectedValue(new Error('сеть недоступна'));

    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('error');
  });

  it('error, когда у аккаунта нет ключа слота на диске', async () => {
    mocks.readSealedForUser.mockResolvedValue(fakeSealed());
    mocks.getLobby.mockResolvedValue(fakeLobby());
    mocks.readKeyForUser.mockResolvedValue(undefined);

    await expect(finishLobbyForAccount(USER, TOKEN, LOBBY)).resolves.toBe('error');
    expect(mocks.fetchPeerList).not.toHaveBeenCalled();
  });
});

describe('finishLobbyForAccount — единое запечатывание на аккаунт', () => {
  it('два одновременных прохода запечатывают строку один раз', async () => {
    mocks.readSealedForUser.mockResolvedValue(undefined);
    mocks.readDraftForUser.mockResolvedValue(fakeDraft());
    mocks.getLobby.mockResolvedValue(fakeLobby());
    mocks.readKeyForUser.mockResolvedValue(fakeKey());
    mocks.fetchPeerList.mockResolvedValue(fakePeers());

    const gate = deferred<{ sealed: SealedVote }>();
    mocks.sealVote.mockReturnValue(gate.promise);

    const first = finishLobbyForAccount(USER, TOKEN, 555);
    const second = finishLobbyForAccount(USER, TOKEN, 555);
    gate.resolve({ sealed: fakeSealed() });

    const [a, b] = await Promise.all([first, second]);
    expect(mocks.sealVote).toHaveBeenCalledTimes(1);
    expect(a).toBe('submitted');
    expect(b).toBe('submitted');
  });
});
