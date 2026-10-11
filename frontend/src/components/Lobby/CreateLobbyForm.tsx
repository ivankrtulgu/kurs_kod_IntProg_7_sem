import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { createLobby } from '../../api/lobbies';
import { useMutation } from '../../hooks/useApi';
import { useAuthStore } from '../../store/auth';
import { VOTING_TYPES, type CreateLobbyRequest, type VotingType } from '../../types';
import { pluralNamed, votingTypeHint, votingTypeLabel } from '../../utils/format';

const ALTERNATIVES_MIN = 2;
const ALTERNATIVES_MAX = 20;
const ALTERNATIVE_MAX_LENGTH = 200;
/**
 * Нижняя граница N = K, зеркалит `MIN_EXPERTS` в `backend/app/models/lobbies.py`.
 *
 * Итоговые суммы оценок публикуются открытым текстом — это и есть результат
 * голосования, — а каждый эксперт знает свои собственные оценки, потому что
 * вводил их сам. Поэтому участник всегда вычитает из итога свои значения и
 * получает точную сумму оценок всех остальных. При двух экспертах в остатке
 * остаётся ровно полный набор оценок второго: он восстанавливается точно, без
 * атаки на криптографию. При трёх остаётся только сумма двух других, а это не
 * оценка ни одного из них. Значит 3 — точное значение, а не запас, и понижать
 * его нельзя.
 */
const EXPERTS_MIN = 3;
const EXPERTS_MAX = 20;
const EXPERTS_MIN_REASON =
  `минимум ${EXPERTS_MIN} эксперта: итоговые суммы публикуются открытым текстом, ` +
  'а свои оценки каждый эксперт знает сам, поэтому при двух экспертах любой из них ' +
  'вычёл бы из итога свои значения и получил оценки второго точно';
const INVITED_MIN = 1;
const INVITED_MAX = 20;
const TITLE_MAX = 200;

interface Errors {
  title?: string;
  alternatives?: string;
  experts?: string;
  invited?: string;
  scores?: string;
  general?: string;
}

const TYPE_ORDER: readonly VotingType[] = VOTING_TYPES;

export function CreateLobbyForm(): JSX.Element {
  const navigate = useNavigate();
  const currentUser = useAuthStore((state) => state.user);

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [votingType, setVotingType] = useState<VotingType>('ranking');
  const [alternatives, setAlternatives] = useState<string[]>(['', '']);
  const [expertsRequired, setExpertsRequired] = useState(3);
  const [invited, setInvited] = useState<string[]>(['']);
  const [scoreMin, setScoreMin] = useState(1);
  const [scoreMax, setScoreMax] = useState(5);
  const [errors, setErrors] = useState<Errors>({});

  const { run, pending, error: submitError } = useMutation(createLobby);

  const isScores = votingType === 'scores';

  /** Валидация ровно по правилам §5.2. */
  function validate(): Errors {
    const next: Errors = {};

    const trimmedTitle = title.trim();
    if (trimmedTitle === '') next.title = 'Введите название лобби';
    else if (trimmedTitle.length > TITLE_MAX) next.title = `Не длиннее ${TITLE_MAX} символов`;

    const cleaned = alternatives.map((item) => item.trim());
    const validAlternatives = cleaned.filter((item) => item !== '');
    if (validAlternatives.length < ALTERNATIVES_MIN) {
      next.alternatives = `Нужно от ${ALTERNATIVES_MIN} до ${ALTERNATIVES_MAX} альтернатив`;
    } else if (cleaned.length > ALTERNATIVES_MAX) {
      next.alternatives = `Не больше ${ALTERNATIVES_MAX} альтернатив`;
    } else if (cleaned.some((item) => item.length > ALTERNATIVE_MAX_LENGTH)) {
      next.alternatives = `Каждая альтернатива — не длиннее ${ALTERNATIVE_MAX_LENGTH} символов`;
    } else {
      const seen = new Set(validAlternatives.map((item) => item.toLowerCase()));
      if (seen.size !== validAlternatives.length) {
        next.alternatives = 'Альтернативы должны быть уникальны (без учёта регистра)';
      }
    }

    if (!Number.isInteger(expertsRequired) || expertsRequired < EXPERTS_MIN) {
      next.experts = `Нужно ${EXPERTS_MIN_REASON}`;
    } else if (expertsRequired > EXPERTS_MAX) {
      next.experts = `Не больше ${EXPERTS_MAX} экспертов`;
    }

    const usernames = invited.map((item) => item.trim()).filter((item) => item !== '');
    if (usernames.length < INVITED_MIN) {
      next.invited = 'Пригласите хотя бы одного эксперта по его имени пользователя';
    } else if (usernames.length > INVITED_MAX) {
      next.invited = `Не больше ${INVITED_MAX} приглашений`;
    } else {
      const unique = new Set(usernames);
      if (unique.size !== usernames.length) {
        next.invited = 'Имена в приглашении не должны повторяться';
      } else if (currentUser !== null && unique.has(currentUser.username)) {
        next.invited = 'Нельзя пригласить самого себя в собственное лобби';
      }
    }

    if (isScores) {
      if (!Number.isInteger(scoreMin) || !Number.isInteger(scoreMax)) {
        next.scores = 'Границы шкалы должны быть целыми';
      } else if (scoreMin >= scoreMax) {
        next.scores = 'Нижняя граница должна быть строго меньше верхней';
      }
    }

    return next;
  }

  const validation = useMemo(validate, [
    title,
    alternatives,
    expertsRequired,
    invited,
    scoreMin,
    scoreMax,
    isScores,
    currentUser,
  ]);
  const isValid = Object.keys(validation).length === 0;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    const request: CreateLobbyRequest = {
      title: title.trim(),
      description: description.trim() === '' ? null : description.trim(),
      voting_type: votingType,
      alternatives: alternatives.map((item) => item.trim()).filter((item) => item !== ''),
      experts_required: expertsRequired,
      invited_usernames: invited.map((item) => item.trim()).filter((item) => item !== ''),
      score_min: isScores ? scoreMin : null,
      score_max: isScores ? scoreMax : null,
    };

    const lobby = await run(request);
    if (lobby !== null) navigate(`/lobbies/${lobby.id}`);
  }

  function patchAlternative(index: number, value: string): void {
    setAlternatives((previous) => previous.map((item, i) => (i === index ? value : item)));
  }

  function patchInvited(index: number, value: string): void {
    setInvited((previous) => previous.map((item, i) => (i === index ? value : item)));
  }

  return (
    <form
      className="stack reveal"
      onSubmit={(event) => void handleSubmit(event)}
      noValidate
    >
      <section className="card stack">
        <div className="card__head">
          <h3>Сессия голосования</h3>
          <span className="caps">шаг 1</span>
        </div>

        <div className="field">
          <label htmlFor="lobby-title">Название</label>
          <input
            id="lobby-title"
            className="input"
            value={title}
            maxLength={TITLE_MAX}
            placeholder="Например: выбор поставщика логистики"
            onChange={(event) => setTitle(event.target.value)}
          />
          {errors.title !== undefined ? (
            <span className="hint hint--error">{errors.title}</span>
          ) : null}
        </div>

        <div className="field">
          <label htmlFor="lobby-desc">Описание (необязательно)</label>
          <textarea
            id="lobby-desc"
            className="textarea"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </div>
      </section>

      <section className="card stack">
        <div className="card__head">
          <h3>Тип голосования</h3>
          <span className="caps">шаг 2</span>
        </div>

        <div className="pick-grid" role="radiogroup" aria-label="Тип голосования">
          {TYPE_ORDER.map((type) => (
            <label className="pick" key={type}>
              <input
                type="radio"
                name="voting-type"
                value={type}
                checked={votingType === type}
                onChange={() => setVotingType(type)}
              />
              <span className="pick__title">
                <span className="pick__dot" aria-hidden="true" />
                {votingTypeLabel(type)}
              </span>
              <span className="pick__text">{votingTypeHint(type)}</span>
            </label>
          ))}
        </div>

        {isScores ? (
          <div className="grid-2 rule-top">
            <div className="field">
              <label htmlFor="score-min">Минимальная оценка</label>
              <input
                id="score-min"
                className="input input--num"
                type="number"
                step={1}
                value={scoreMin}
                onChange={(event) => setScoreMin(Number(event.target.value))}
              />
            </div>
            <div className="field">
              <label htmlFor="score-max">Максимальная оценка</label>
              <input
                id="score-max"
                className="input input--num"
                type="number"
                step={1}
                value={scoreMax}
                onChange={(event) => setScoreMax(Number(event.target.value))}
              />
            </div>
            {validation.scores !== undefined ? (
              <p className="hint hint--error" style={{ gridColumn: '1 / -1' }}>
                {validation.scores}
              </p>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="card stack">
        <div className="card__head">
          <h3>Альтернативы</h3>
          <span className="caps">
            {alternatives.length} / {ALTERNATIVES_MAX}
          </span>
        </div>

        <div className="edit-list">
          {alternatives.map((value, index) => (
            <div className="edit-row" key={index}>
              <span className="edit-row__index">{index + 1}</span>
              <input
                className="input"
                value={value}
                maxLength={ALTERNATIVE_MAX_LENGTH}
                placeholder={`Альтернатива ${index + 1}`}
                aria-label={`Альтернатива ${index + 1}`}
                onChange={(event) => patchAlternative(index, event.target.value)}
              />
              <button
                type="button"
                className="btn btn--icon"
                title="Убрать альтернативу"
                aria-label={`Убрать альтернативу ${index + 1}`}
                disabled={alternatives.length <= ALTERNATIVES_MIN}
                onClick={() =>
                  setAlternatives((previous) => previous.filter((_, i) => i !== index))
                }
              >
                ×
              </button>
            </div>
          ))}
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn"
            disabled={alternatives.length >= ALTERNATIVES_MAX}
            onClick={() => setAlternatives((previous) => [...previous, ''])}
          >
            + Добавить альтернативу
          </button>
          <span className="hint">От 2 до 20, имена должны быть уникальны</span>
        </div>

        {errors.alternatives !== undefined ? (
          <p className="hint hint--error">{errors.alternatives}</p>
        ) : null}
      </section>

      <section className="card stack">
        <div className="card__head">
          <h3>Эксперты и порог завершения</h3>
          <span className="caps">шаг 4</span>
        </div>

        <div className="field" style={{ maxWidth: '18rem' }}>
          <label htmlFor="experts-required">
            Требуется экспертов для завершения сессии (K = число долей)
          </label>
          <input
            id="experts-required"
            className="input input--num"
            type="number"
            min={EXPERTS_MIN}
            max={EXPERTS_MAX}
            step={1}
            value={expertsRequired}
            onChange={(event) => setExpertsRequired(Number(event.target.value))}
          />
          <span className="hint">
            {EXPERTS_MIN}–{EXPERTS_MAX}. Каждая оценка будет разбита на столько же долей.
            Ниже {EXPERTS_MIN} нельзя: итог публикуется открытым текстом, и при двух
            экспертах любой из них восстановил бы оценки другого, вычтя свои из итога.
          </span>
          {validation.experts !== undefined ? (
            <span className="hint hint--error">{validation.experts}</span>
          ) : null}
        </div>

        <div className="hairline" />

        <div className="edit-list">
          {invited.map((value, index) => (
            <div className="edit-row" key={index}>
              <span className="edit-row__index">{index + 1}</span>
              <input
                className="input"
                value={value}
                placeholder="username эксперта"
                aria-label={`Имя эксперта ${index + 1}`}
                autoComplete="off"
                onChange={(event) => patchInvited(index, event.target.value)}
              />
              <button
                type="button"
                className="btn btn--icon"
                title="Убрать приглашение"
                aria-label={`Убрать приглашение ${index + 1}`}
                disabled={invited.length <= INVITED_MIN}
                onClick={() => setInvited((previous) => previous.filter((_, i) => i !== index))}
              >
                ×
              </button>
            </div>
          ))}
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn"
            disabled={invited.length >= INVITED_MAX}
            onClick={() => setInvited((previous) => [...previous, ''])}
          >
            + Пригласить эксперта
          </button>
          <span className="hint">
            Каждому имени автоматически выдаётся одноразовый токен-ссылка
          </span>
        </div>

        {errors.invited !== undefined ? (
          <p className="hint hint--error">{errors.invited}</p>
        ) : null}
      </section>

      {submitError !== null ? (
        <p className="note note--danger" role="alert">
          {submitError}
        </p>
      ) : null}

      <div className="row-between">
        <span className="hint">
          После создания каждому приглашённому будет выдан одноразовый токен для входа в лобби.
          {alternatives.length > 0
            ? ` Сейчас альтернатив: ${pluralNamed(
                alternatives.filter((item) => item.trim() !== '').length,
                'альтернатива',
              )}.`
            : ''}
        </span>
        <button type="submit" className="btn btn--primary" disabled={!isValid || pending}>
          {pending ? 'Создаём…' : 'Создать лобби'}
        </button>
      </div>
    </form>
  );
}
