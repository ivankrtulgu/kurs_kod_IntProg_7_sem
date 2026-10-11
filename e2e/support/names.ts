/**
 * Уникальные имена пользователей на каждый прогон.
 *
 * Имена глобально уникальны (`users.username UNIQUE`), поэтому генератор обязан
 * исключать коллизии между прогонами и внутри одного прогона — иначе второй
 * запуск падал бы на `400 username is already taken`.
 *
 * Имя строится как `<роль><латиница><цифры><порядковый номер>`: суффиксы дают
 * уникальность без внешних источников энтропии (только `Math.random`).
 */

const UPPERCASE_LATIN = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' as const;

let sequence = 0;

function latinWord(length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += UPPERCASE_LATIN.charAt(Math.floor(Math.random() * UPPERCASE_LATIN.length));
  }
  return out;
}

function digits(length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += String(Math.floor(Math.random() * 10));
  return out;
}

export interface UserCredentials {
  readonly username: string;
  readonly password: string;
}

/** `ownXKZ7311` / `expQRT4821` — читаемо в логах, уникально в пределах прогона. */
export function uniqueUsername(role: 'own' | 'exp'): string {
  sequence += 1;
  return `${role}${latinWord(3)}${digits(3)}${sequence}`;
}

export function strongPassword(): string {
  return `pw-${latinWord(4)}-${digits(4)}`;
}

export function createCredentials(role: 'own' | 'exp'): UserCredentials {
  return { username: uniqueUsername(role), password: strongPassword() };
}

export function createUserSet(
  role: 'own' | 'exp',
  count: number,
): readonly UserCredentials[] {
  return Array.from({ length: count }, () => createCredentials(role));
}

export function uniqueLobbyTitle(prefix: string): string {
  return `${prefix} ${latinWord(4)}-${digits(2)}`;
}
