/**
 * Шапка страницы голосования: что это за лобби, какого типа голосование и
 * сколько в сессии слотов. Вынесена из `VoteShell`, потому что это неизменная
 * «визитка», которой нечего знать ни о ключах, ни о фазах.
 */

import type { LobbyDetail } from '../../types';
import { pluralNamed, votingTypeLabel } from '../../utils/format';

export function VoteHeader({ lobby }: { lobby: LobbyDetail }): JSX.Element {
  return (
    <>
      <header className="page-head">
        <div>
          <p className="page-head__eyebrow">лобби №{lobby.id} · конфиденциальный ввод</p>
          <h1>{lobby.title}</h1>
          <p className="lede" style={{ marginTop: 'var(--s-2)' }}>
            {votingTypeLabel(lobby.voting_type)} ·{' '}
            {pluralNamed(lobby.alternatives.length, 'альтернатива')} · участников:{' '}
            <span className="mono">{lobby.experts_required}</span>
          </p>
        </div>
      </header>

      <p className="note note--indigo">
        Ваша оценка не покидает это устройство в понятном виде: перед отправкой она
        разбивается на части и каждая защищается от постороннего чтения. Сервер
        получает только нечитаемые куски и не может сложить их в чью-то оценку.
        Когда все ответят, вы увидите только общий итог — ничьи отдельные оценки в нём
        не восстанавливаются.
      </p>
    </>
  );
}
