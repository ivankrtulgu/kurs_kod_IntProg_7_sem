import type { Direction, LobbyStatus, VotingType } from '../types';

const RU_DATE = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const RU_DATE_LONG = new Intl.DateTimeFormat('ru-RU', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

const RU_NUMBER = new Intl.NumberFormat('ru-RU');

/** Дата-время из ISO-строки; при мусоре на входе — тире, а не «Invalid Date». */
export function formatDateTime(iso: string | null | undefined, long = false): string {
  if (iso === null || iso === undefined || iso === '') return '—';
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return '—';
  return long ? RU_DATE_LONG.format(parsed) : RU_DATE.format(parsed);
}

export function formatNumber(value: number): string {
  return RU_NUMBER.format(value);
}

/** Символ отсутствующего значения (borda_scores/concordance_w = null). */
export const EM_DASH = '—';

export function formatNullable(value: number | null | undefined, digits = 3): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return EM_DASH;
  if (Number.isInteger(value)) return RU_NUMBER.format(value);
  return value.toFixed(digits).replace(/\.?0+$/, '');
}

const VOTING_TYPE_LABELS: Record<VotingType, string> = {
  ranking: 'Порядок',
  ranking_with_ties: 'Порядок с ничьими',
  scores: 'Оценки по шкале',
  single_choice: 'Один выбор',
};

/**
 * Подписи типов намеренно без терминов.
 *
 * Раньше здесь стояло «Применяются сумма, Борда, коэффициент W» и «передаётся
 * поправка T_k для формулы W». Пользователь выбирает способ голосования, а не
 * метод агрегации: название метода не помогает ответить на вопрос «как мне
 * оценивать варианты» и только отталкивает. Математика осталась в документации,
 * где ей и место.
 */
const VOTING_TYPE_HINTS: Record<VotingType, string> = {
  ranking: 'Расставьте варианты от лучшего к худшему. Место 1 — лучший.',
  ranking_with_ties: 'То же, но можно отметить несколько вариантов как равнозначные.',
  scores: 'Поставьте каждому варианту оценку по шкале. Больше — лучше.',
  single_choice: 'Выберите один вариант. Побеждает набравший больше голосов.',
};

export function votingTypeLabel(type: VotingType): string {
  return VOTING_TYPE_LABELS[type];
}

export function votingTypeHint(type: VotingType): string {
  return VOTING_TYPE_HINTS[type];
}

const DIRECTION_LABELS: Record<Direction, string> = {
  lower_better: 'Меньше — лучше',
  higher_better: 'Больше — лучше',
};

export function directionLabel(direction: Direction): string {
  return DIRECTION_LABELS[direction];
}

const STATUS_LABELS: Record<LobbyStatus, string> = {
  active: 'Идёт сбор',
  completed: 'Завершено',
};

export function statusLabel(status: LobbyStatus): string {
  return STATUS_LABELS[status];
}

const METHOD_LABELS: Record<string, string> = {
  sum: 'Сумма',
  borda: 'Баллы по местам',
  kendall_w: 'Согласованность',
};

export function methodLabel(method: string): string {
  return METHOD_LABELS[method] ?? method;
}

/**
 * Одна строка-пояснение под каждым методом.
 *
 * Названия здесь не повторяют пояснение, а дополняют его: раньше «Сумма оценок»
 * стояло и для ранжирования, где на деле суммируются места, — имя подсказывало
 * одно, а текст-подсказка — другое.
 */
const DIRECTION_METRIC_SUMMARY: Record<Direction, string> = {
  lower_better: 'суммируются места каждого эксперта',
  higher_better: 'суммируются оценки каждого эксперта',
};

export function methodNote(method: string, direction: Direction): string {
  if (method === 'sum') {
    return `${DIRECTION_METRIC_SUMMARY[direction]}; ${directionLabel(direction).toLowerCase()}`;
  }
  if (method === 'borda') return 'места превращаются в баллы; больше — лучше';
  return 'насколько эксперты согласны между собой; 1 — полное совпадение';
}

const AUDIT_LABELS: Record<string, string> = {
  register: 'Регистрация',
  login: 'Вход',
  create_lobby: 'Создание лобби',
  invite: 'Приглашение эксперта',
  join: 'Вход в лобби по токену',
  publish_key: 'Публикация ключа',
  submit_shares: 'Отправка долей',
};

export function auditActionLabel(action: string): string {
  return AUDIT_LABELS[action] ?? action;
}

const PLURALS: ReadonlyArray<readonly [string, string, string]> = [
  ['альтернатива', 'альтернативы', 'альтернатив'],
  ['эксперт', 'эксперта', 'экспертов'],
  ['доля', 'доли', 'долей'],
  ['запись', 'записи', 'записей'],
  ['вариант', 'варианта', 'вариантов'],
];

export function plural(count: number, forms: readonly [string, string, string]): string {
  const abs = Math.abs(count) % 100;
  const tail = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (tail > 1 && tail < 5) return forms[1];
  if (tail === 1) return forms[0];
  return forms[2];
}

export function pluralNamed(
  count: number,
  noun: 'альтернатива' | 'эксперт' | 'доля' | 'запись' | 'вариант',
): string {
  const forms = PLURALS.find((entry) => entry[0] === noun);
  return forms === undefined ? '' : `${count} ${plural(count, forms)}`;
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** 0…1 → процент для шкалы под печатью. */
export function asPercent(value: number, digits = 0): string {
  const clamped = Math.min(1, Math.max(0, value));
  return `${(clamped * 100).toFixed(digits)}%`;
}

/** Доля прогресса, безопасная при required = 0. */
export function progressRatio(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(1, Math.max(0, done / total));
}
