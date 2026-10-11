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
  { stage: 'peers', mark: '1', title: 'Начало', note: 'ждём, пока за все участники' },
  { stage: 'phase1', mark: '2', title: 'Оценка', note: 'вы выбираете и отправляете' },
  { stage: 'phase2', mark: '3', title: 'Завершение', note: 'ждём остальных ответов' },
];

/** Порядковый номер этапа для сравнения «позади / здесь / впереди». */
const POSITION: Record<Stage, number> = { peers: 0, phase1: 1, barrier: 2, phase2: 2, done: 3 };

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
        const isCurrent = step.stage === 'phase2' ? current >= 2 : position === current;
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
