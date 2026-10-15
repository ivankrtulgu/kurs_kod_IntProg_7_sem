/**
 * Хранилище токенов всех аккаунтов, которыми в ЭТОМ браузере логинились.
 *
 * ## Зачем
 *
 * Маскированную строку эксперта может отправить только его браузер и только его
 * ключом — сервер кладёт строку в слот того, кем запрос аутентифицирован. Пока
 * человек голосует одним аккаунтом и держит вкладку, этого достаточно. Но стоит
 * проголосовать тремя аккаунтами по очереди в одной вкладке — и в памяти
 * приложения остаются ключи и черновики ВСЕХ трёх, а токен только последнего.
 * Фоновый дозавершитель обслуживал лишь текущего и не мог отправить за первых
 * двух: лобби навсегда застревало на «1 / 3».
 *
 * Здесь эта дыра и закрывается: токен каждого вошедшего аккаунта кладётся рядом с
 * его ключами, и последний залогиненный дожимает отправку за остальных.
 *
 * ## Модель угроз
 *
 * Ответственность осознанная и уместная для локального учебного развёртывания:
 * браузер держит токены аккаунтов, которыми в нём воспользовались, поэтому при
 * их повторном входе сервер уже не сможет отличить «сам зашёл» от «дожали за
 * него» — и не должен пытаться. Сами оценки при этом остаются замаскированными:
 * токен лишь позволяет ПОСТАВИТЬ строку в нужный слот, а не прочитать чужую.
 *
 * Ключи (`store/expertSession`) всё это время лежат отдельно и не покидают
 * устройство: токен — пропуск к серверу, ключ — то, чем строка подписывается.
 *
 * ## Почему отдельная база
 *
 * Токены и ключи переживают перезагрузку, но природа у них разная: ключ
 * неизвлекаемый и живёт под `<userId>:<lobbyId>`, токен — простая строка под
 * `userId`. Общая база связала бы их версии: добавление поля в токены заставило бы
 * поднимать версию всей сессии. Отдельная база `smpc-account-vault` растит версию
 * независимо.
 */

/** Запись хранилища: кто это и чем он аутентифицируется. */
export interface VaultedAccount {
  userId: number;
  username: string;
  token: string;
}

const DB_NAME = 'smpc-account-vault';
const DB_VERSION = 1;
const STORE = 'tokens';

/**
 * Зеркало в памяти.
 *
 * Нужно по двум причинам. Первая: `IndexedDB` может быть недоступна (приватный
 * режим, заблокированное хранилище) — тогда аккаунты всё равно должны дожиматься,
 * хотя бы в пределах одной вкладки. Вторая: тесты идут в среде `node`, где
 * `indexedDB` нет вовсе, а модуль не имеет права падать от одного лишь импорта.
 */
const memory = new Map<number, VaultedAccount>();

/** Потолок ожидания хранилища — та же причина, что и в `expertSession`. */
const STORE_TIMEOUT_MS = 3000;

function hasIndexedDb(): boolean {
  return typeof indexedDB !== 'undefined';
}

function withTimeout<T>(work: Promise<T>, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (value: T) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const timer = setTimeout(() => finish(fallback), STORE_TIMEOUT_MS);
    work.then(
      (value) => {
        clearTimeout(timer);
        finish(value);
      },
      () => {
        clearTimeout(timer);
        finish(fallback);
      },
    );
  });
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB недоступна'));
    request.onblocked = () => reject(new Error('IndexedDB заблокирована другой вкладкой'));
  });
}

async function putRecord(record: VaultedAccount): Promise<void> {
  const work = (async (): Promise<void> => {
    const db = await openDatabase();
    await new Promise<void>((resolve) => {
      const put = db.transaction(STORE, 'readwrite').objectStore(STORE).put(record, record.userId);
      put.onsuccess = () => resolve();
      put.onerror = () => resolve();
    });
  })().catch(() => undefined);
  await withTimeout(work, undefined);
}

async function getAllRecords(): Promise<VaultedAccount[]> {
  const work = (async (): Promise<VaultedAccount[]> => {
    const db = await openDatabase();
    if (!db.objectStoreNames.contains(STORE)) return [];
    return new Promise<VaultedAccount[]>((resolve) => {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
      request.onsuccess = () => resolve(request.result as VaultedAccount[]);
      request.onerror = () => resolve([]);
    });
  })().catch(() => []);
  return withTimeout(work, []);
}

async function removeRecord(userId: number): Promise<void> {
  const work = (async (): Promise<void> => {
    const db = await openDatabase();
    await new Promise<void>((resolve) => {
      const del = db.transaction(STORE, 'readwrite').objectStore(STORE).delete(userId);
      del.onsuccess = () => resolve();
      del.onerror = () => resolve();
    });
  })().catch(() => undefined);
  await withTimeout(work, undefined);
}

/**
 * Запомнить токен аккаунта. Идемпотентно: повторный вход тем же именем
 * перезаписывает запись свежим токеном (старый мог истечь).
 */
export async function rememberAccountToken(account: VaultedAccount): Promise<void> {
  memory.set(account.userId, account);
  if (hasIndexedDb()) await putRecord(account);
}

/**
 * Все аккаунты этого браузера. Диск и память сливаются, при расхождении побеждает
 * память: в пределах вкладки она всегда свежее.
 */
export async function listVaultedAccounts(): Promise<VaultedAccount[]> {
  const merged = new Map<number, VaultedAccount>();
  if (hasIndexedDb()) {
    for (const record of await getAllRecords()) merged.set(record.userId, record);
  }
  for (const record of memory.values()) merged.set(record.userId, record);
  return [...merged.values()];
}

/** Токен одного аккаунта; `undefined`, если он не сохранялся. */
export async function readAccountToken(userId: number): Promise<VaultedAccount | undefined> {
  const fromMemory = memory.get(userId);
  if (fromMemory !== undefined) return fromMemory;
  if (!hasIndexedDb()) return undefined;
  const records = await getAllRecords();
  const found = records.find((record) => record.userId === userId);
  if (found !== undefined) memory.set(userId, found);
  return found;
}

/** Забыть аккаунт — например, после явного выхода «навсегда». */
export async function forgetAccount(userId: number): Promise<void> {
  memory.delete(userId);
  if (hasIndexedDb()) await removeRecord(userId);
}

/** Только для тестов: сбросить зеркало памяти между случаями. */
export function resetVaultMemoryForTests(): void {
  memory.clear();
}
