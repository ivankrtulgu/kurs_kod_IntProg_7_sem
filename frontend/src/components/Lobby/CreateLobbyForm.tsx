import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { listContacts } from '../../api/contacts';
import { createLobby } from '../../api/lobbies';
import { useMutation } from '../../hooks/useApi';
import {
  VOTING_TYPES,
  type Contact,
  type CreateLobbyRequest,
  type VotingType,
} from '../../types';
import { pluralNamed, votingTypeHint, votingTypeLabel } from '../../utils/format';
import { parseInviteeInput, validateInviteeInput } from '../../utils/invites';
import { ContactsPanel } from '../Contacts/ContactsPanel';

const ALTERNATIVES_MIN = 2;
const ALTERNATIVES_MAX = 100;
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
const EXPERTS_MAX = 100;
const EXPERTS_MIN_REASON =
  `минимум ${EXPERTS_MIN} эксперта — иначе при двух участниках можно было бы вычислить ` +
  'оценку другого';
const INVITES_MAX = 100;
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

  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [votingType, setVotingType] = useState<VotingType>('ranking');
  const [alternatives, setAlternatives] = useState<string[]>(['', '']);
  const [expertsRequired, setExpertsRequired] = useState(3);
  // Одно поле вместо списка: в строке смешиваются ID и ники («12 alice»),
  // а разбираются они по тому, цифра это или нет. Так владелец не обязан знать,
  // в каком именно поле что писать, и не делает два списка ради одного приглашения.
  const [who, setWho] = useState('');
  const [openLinks, setOpenLinks] = useState(0);
  const [scoreMin, setScoreMin] = useState(1);
  const [scoreMax, setScoreMax] = useState(5);
  // Итоги по умолчанию видны всем участникам; галочка лишь позволяет владельцу
  // скрыть их (страница итогов останется доступной только ему).
  const [shareResults, setShareResults] = useState(true);
  const [errors, setErrors] = useState<Errors>({});

  const { run, pending, error: submitError } = useMutation(createLobby);

  const isScores = votingType === 'scores';

  // Книга подгружается здесь, чтобы её можно было наполнить прямо в этой форме и
  // сразу выбрать нужных людей. Ошибку загрузки молча переживаем: приглашение по ID
  // работает и без книги, книга только ускоряет выбор.
  const [contacts, setContacts] = useState<Contact[]>([]);
  const reloadContacts = useCallback(async () => {
    try {
      setContacts(await listContacts());
    } catch {
      setContacts([]);
    }
  }, []);

  useEffect(() => {
    void reloadContacts();
  }, [reloadContacts]);

  /** Чип подставляет ID в поле приглашения, но не отправляет его сам. */
  function pickContact(contact: Contact): void {
    setWho((previous) =>
      previous.trim() === '' ? String(contact.id) : `${previous.trim()} ${contact.id}`,
    );
  }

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

    const inviteError = validateInviteeInput(who, openLinks, INVITES_MAX);
    if (inviteError !== null) next.invited = inviteError;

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
    who,
    openLinks,
    scoreMin,
    scoreMax,
    isScores,
  ]);
  const isValid = Object.keys(validation).length === 0;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    // `POST /lobbies` принимает `invited_user_ids` / `invited_usernames`, тогда как
    // `POST /lobbies/{id}/invite` — `user_ids` / `usernames`. Имена полей расходятся,
    // поэтому спред результата `parseInviteeInput` здесь недопустим: лишний ключ
    // Pydantic молча отбросил бы, приглашение вышло бы пустым, и клиент получал
    // `invalid request payload` вместо лобби. Переименовываем явно.
    const { user_ids, usernames } = parseInviteeInput(who);
    const request: CreateLobbyRequest = {
      title: title.trim(),
      description: description.trim() === '' ? null : description.trim(),
      voting_type: votingType,
      alternatives: alternatives.map((item) => item.trim()).filter((item) => item !== ''),
      experts_required: expertsRequired,
      invited_user_ids: user_ids,
      invited_usernames: usernames,
      open_links: openLinks,
      score_min: isScores ? scoreMin : null,
      score_max: isScores ? scoreMax : null,
      share_results: shareResults,
    };

    const lobby = await run(request);
    if (lobby !== null) navigate(`/lobbies/${lobby.id}`);
  }

  function patchAlternative(index: number, value: string): void {
    setAlternatives((previous) => previous.map((item, i) => (i === index ? value : item)));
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
          <span className="hint">
            От {ALTERNATIVES_MIN} до {ALTERNATIVES_MAX}, имена должны быть уникальны
          </span>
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
            От {EXPERTS_MIN} до {EXPERTS_MAX}. Меньше {EXPERTS_MIN} нельзя: итог
            публикуется открытым текстом, и при двух экспертах любой из них сумел бы
            вычесть свою оценку из общего результата и узнать оценку другого.
          </span>
          {validation.experts !== undefined ? (
            <span className="hint hint--error">{validation.experts}</span>
          ) : null}
        </div>

        <div className="hairline" />

        <div className="field">
          <label htmlFor="lobby-invite">Кого пригласить</label>
          <input
            id="lobby-invite"
            className="input"
            value={who}
            autoComplete="off"
            placeholder="12 alice 13"
            onChange={(event) => setWho(event.target.value)}
          />
          <span className="hint">
            Напишите <strong>ID</strong> (его видно в шапке справа от ника) или имя
            пользователя. Можно оба сразу через пробел. Каждому приглашённому
            выдаётся одноразовая ссылка для входа.
          </span>
          {validation.invited !== undefined ? (
            <span className="hint hint--error">{validation.invited}</span>
          ) : null}
        </div>

        <div className="field" style={{ maxWidth: '20rem' }}>
          <label htmlFor="lobby-open-links">Ссылок без адресата</label>
          <input
            id="lobby-open-links"
            className="input input--num"
            type="number"
            min={0}
            max={INVITES_MAX}
            step={1}
            value={openLinks}
            onChange={(event) => setOpenLinks(Number(event.target.value))}
          />
          <span className="hint">
            Если не знаете, кто именно придёт: такую ссылку откроет любой
            зарегистрированный и станет участником.
          </span>
        </div>

        <div className="hairline" />

        <div className="field">
          <label className="check" htmlFor="lobby-share-results">
            <input
              id="lobby-share-results"
              type="checkbox"
              checked={shareResults}
              onChange={(event) => setShareResults(event.target.checked)}
            />
            Показывать итоги участникам
          </label>
          <span className="hint">
            Если выключить: факт завершения участники увидят (статус «завершено»),
            но страницу итогов откроет только организатор — экспертам она ответит отказом.
          </span>
        </div>
      </section>

      {/* Книга подключена здесь по той же причине, что и на странице лобби: наполнить
          её надо заранее, а выбирать из неё удобнее в момент, когда видно поле
          приглашения. Чип подставляет ID — отправку по-прежнему жмёт владелец. */}
      <section className="card stack">
        <div className="card__head">
          <h3>Контакты</h3>
          <span className="caps">нажмите, чтобы добавить в приглашение</span>
        </div>
        <ContactsPanel
          contacts={contacts}
          onChanged={reloadContacts}
          onPick={pickContact}
          pickedIds={parseInviteeInput(who).user_ids}
          pickLabel="Пригласить"
        />
      </section>

      {submitError !== null ? (
        <p className="note note--danger" role="alert">
          {submitError}
        </p>
      ) : null}

      <div className="row-between">
        <span className="hint">
          После создания каждому приглашённому будет выдана ссылка для входа в лобби.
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
