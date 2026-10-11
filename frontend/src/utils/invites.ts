/**
 * Разбор строки приглашения: ID или ники, вперемешку.
 *
 * Владелец узнаёт человека по ID (его называют друг другу) или по нику, если
 * человек уже известен. Обязывать его выбирать одно из двух — значит заставлять
 * помнить, в какое поле что писать, и заполнять два списка ради одного приглашения.
 * Поэтому строка разбирается целиком: цифры считаются ID, остальное — никами.
 *
 * Правило «цифры — это ID» необратимо: ник `007` (сервер такой допускает, минимум
 * три символа) через него не пригласить. Это осознанный размен в пользу ID,
 * потому что спутать `007` с семёркой опаснее, чем отказать в приглашении по
 * нику: человек, которого звали по ID, получил бы приглашение не туда.
 */

export interface InviteeInput {
  user_ids: number[];
  usernames: string[];
}

/** Разделители: пробелы, запятые и точки с запятой — как в обычном списке. */
const SEPARATORS = /[\s,;]+/;

export function tokenizeInviteeInput(value: string): string[] {
  return value
    .split(SEPARATORS)
    .map((item) => item.replace(/^#/, '').trim())
    .filter((item) => item !== '');
}

/**
 * Разбирает строку на ID и ники. Только цифры считаются ID, поэтому `12` и
 * `alice` не путаются между собой, а смешанная строка разбирается корректно.
 */
export function parseInviteeInput(value: string): InviteeInput {
  const user_ids: number[] = [];
  const usernames: string[] = [];
  for (const token of tokenizeInviteeInput(value)) {
    if (/^\d+$/.test(token)) user_ids.push(Number(token));
    else usernames.push(token);
  }
  return { user_ids, usernames };
}

/**
 * Сообщение об ошибке для строки приглашения либо `null`, если всё в порядке.
 *
 * `open_links` — сколько выдаётся ссылок без адресата: они тоже занимают места
 * в лобби, поэтому считаются вместе с именами, и лобби, в которое не может
 * войти ни один человек, отвергается.
 */
export function validateInviteeInput(
  value: string,
  openLinks: number,
  max: number,
): string | null {
  if (!Number.isInteger(openLinks) || openLinks < 0) {
    return 'Сколько ссылок без адресата — целое число не меньше нуля';
  }
  const tokens = tokenizeInviteeInput(value);
  if (tokens.length === 0 && openLinks === 0) {
    return 'Пригласите хотя бы одного: напишите ID или имя, либо выдайте ссылку';
  }
  if (tokens.length + openLinks > max) {
    return `Не больше ${max} приглашений за раз`;
  }
  const { user_ids, usernames } = parseInviteeInput(value);
  if (user_ids.some((id) => id < 1)) {
    return 'ID — положительное число';
  }
  if (new Set(user_ids).size !== user_ids.length) {
    return 'Один и тот же ID указан дважды';
  }
  if (new Set(usernames).size !== usernames.length) {
    return 'Одно и то же имя указано дважды';
  }
  return null;
}
