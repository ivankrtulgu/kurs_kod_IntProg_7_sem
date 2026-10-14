/**
 * Фаза 1: форма оценки и отправка зашифрованных долей.
 *
 * Компоненты ввода не трогаются — они уже выдают `VoteDraft` и ничего не знают
 * про криптографию. Здесь только правильная маршрутизация по типу голосования и
 * кнопка, которая запускает запечатывание.
 *
 * `score_min`/`score_max` объявлены в контракте как `number | null`, а компонент
 * оценок требует числа, поэтому подставляется заведомый диапазон 1…5: без него
 * лобби не должно дойти до голосования, а «тихо» выбранный диапазон честнее, чем
 * `NaN` в ползунке.
 */

import { useCallback } from 'react';

import type { LobbyDetail, VoteDraft } from '../../types';
import { RankingInput } from './RankingInput';
import { RankingWithTiesInput } from './RankingWithTiesInput';
import { ScoresInput } from './ScoresInput';
import { SingleChoiceInput } from './SingleChoiceInput';

const FALLBACK_MIN = 1;
const FALLBACK_MAX = 5;

function DraftInput({
  lobby,
  onDraft,
}: {
  lobby: LobbyDetail;
  onDraft: (draft: VoteDraft) => void;
}): JSX.Element {
  const alternatives = lobby.alternatives;
  // Обработчик обязан быть стабильным: компоненты ввода отдают черновик из
  // `useEffect` с ним в зависимостях, поэтому новая замыкающая на каждом
  // рендере вызывала бы бесконечный цикл «эффект → setState → рендер».
  const handle = useCallback((next: VoteDraft): void => onDraft(next), [onDraft]);

  if (lobby.voting_type === 'ranking') {
    return <RankingInput alternatives={alternatives} onChange={handle} />;
  }
  if (lobby.voting_type === 'ranking_with_ties') {
    return <RankingWithTiesInput alternatives={alternatives} onChange={handle} />;
  }
  if (lobby.voting_type === 'scores') {
    return (
      <ScoresInput
        alternatives={alternatives}
        min={lobby.score_min ?? FALLBACK_MIN}
        max={lobby.score_max ?? FALLBACK_MAX}
        onChange={handle}
      />
    );
  }
  return <SingleChoiceInput alternatives={alternatives} onChange={handle} />;
}

export function PhaseOneForm({
  lobby,
  draft,
  onDraft,
  onSubmit,
  busy,
  error,
  waitingFor,
  total,
  published,
}: {
  lobby: LobbyDetail;
  draft: VoteDraft;
  onDraft: (draft: VoteDraft) => void;
  onSubmit: () => void;
  busy: boolean;
  error: string | null;
  /**
   * Имена участников, у которых ещё нет публичного ключа.
   *
   * Пусто — это не повод отключать форму, а знак, что оценка уйдёт немедленно.
   * Непусто — оценка не уходит сейчас, но и откладывать ранжирование ради
   * ожидания не нужно: значение сохраняется и отправится само.
   */
  waitingFor: readonly string[];
  total: number;
  published: number;
}): JSX.Element {
  const waiting = waitingFor.length > 0;
  const ratio = total === 0 ? 0 : Math.round((published / total) * 100);

  return (
    <section className="card stack" aria-labelledby="phase-one-title">
      <div className="card__head stack stack--tight">
        <span className="caps">шаг 1 · оценка</span>
        <h2 id="phase-one-title" style={{ fontSize: 'var(--t-lg)' }}>
          Ваша оценка
        </h2>
      </div>

      <p className="hint">
        Отправьте оценку один раз и
        <strong> изменить её будет уже нельзя</strong>. Проверьте, всё ли верно,
        перед отправкой.
      </p>

      {waiting ? (
        <div className="card card--sunk stack stack--tight">
          <p className="hint" style={{ margin: 0 }}>
            Ранжировать можно <strong>сразу</strong>. Конверты шифруются под ключи всех
            участников, поэтому отправка уйдёт автоматически — как только подключатся
            оставшиеся. Можно закрыть страницу и вернуться только за результатами.
          </p>
          <div className="lobby-card__foot">
            <span className="num small">
              {published} / {total}
            </span>
            <div className="meter">
              <div className="meter__fill" style={{ width: `${ratio}%` }} />
            </div>
          </div>
          <p className="hint" style={{ margin: 0 }}>
            Ждём: {waitingFor.join(', ')}
          </p>
        </div>
      ) : null}

      <DraftInput lobby={lobby} onDraft={onDraft} />

      {error !== null ? (
        <p className="hint" role="alert" style={{ color: 'var(--danger)' }}>
          {error}
        </p>
      ) : null}

      <div className="btn-row">
        <button
          type="button"
          className="btn btn--primary"
          onClick={onSubmit}
          disabled={busy || !draft.complete}
        >
          {busy ? 'Отправляем…' : waiting ? 'Сохранить оценку' : 'Отправить оценку'}
        </button>
        {!draft.complete ? <span className="hint">заполните все поля</span> : null}
      </div>
    </section>
  );
}
