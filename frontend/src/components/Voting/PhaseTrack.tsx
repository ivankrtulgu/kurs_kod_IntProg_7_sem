/**
 * Индикатор двух фаз — самая важная деталь интерфейса этого протокола.
 *
 * Эксперт обязан понимать, что после отправки фазы 1 его оценка уже необратимо
 * зафиксирована: она зашифрована под чужие ключи, и отозвать её нельзя, пока
 * сессия не завершится. Поэтому шаг «оценка» после перехода явно помечен как
 * закрытый и неактивный, а не просто исчезает.
 */

import type { Stage } from './stages';

interface Step {
  stage: Stage;
  mark: string;
  title: string;
  note: string;
}

const STEPS: readonly Step[] = [
  { stage: 'phase1', mark: '1', title: 'Оценка', note: 'вы выбираете и отправляете' },
  { stage: 'phase2', mark: '2', title: 'Завершение', note: 'ждём остальных ответов' },
];

/**
 * Порядковый номер этапа для сравнения «позади / здесь / впереди».
 *
 * Этапа, на котором ждут подключения всех участников, здесь больше нет —
 * отдельная оценка того, «сколько ещё не зашли», живёт на экране оценки.
 */
const POSITION: Record<Stage, number> = { phase1: 0, barrier: 1, phase2: 1, done: 2 };

export function PhaseTrack({ stage }: { stage: Stage }): JSX.Element {
  const current = POSITION[stage];

  return (
    <ol
      className="stack stack--tight"
      style={{ listStyle: 'none', margin: 0, padding: 0 }}
      aria-label="Шаги голосования"
    >
      {STEPS.map((step) => {
        const position = POSITION[step.stage];
        const isDone = position < current;
        const isCurrent = step.stage === 'phase2' ? current >= 1 : current === 0;
        return (
          <li
            key={step.stage}
            className="card card--sunk"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 'var(--s-3)',
              padding: 'var(--s-3) var(--s-4)',
              opacity: isCurrent ? 1 : 0.62,
            }}
            aria-current={isCurrent ? 'step' : undefined}
          >
            <span className={`badge${isDone ? ' badge--ok' : isCurrent ? ' badge--solid' : ''}`}>
              {isDone ? '✓' : step.mark}
            </span>
            <span className="stack stack--tight" style={{ gap: 2, minWidth: 0 }}>
              <strong style={{ fontSize: 'var(--t-sm)' }}>{step.title}</strong>
              <span className="hint">{isDone ? 'завершено' : step.note}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
