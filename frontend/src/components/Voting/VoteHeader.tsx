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
            {pluralNamed(lobby.alternatives.length, 'альтернатива')} · слотов в сессии:{' '}
            <span className="mono">N = {lobby.experts_required}</span>
          </p>
        </div>
      </header>

      <p className="note note--indigo">
        Оценка не покидает это устройство. Перед отправкой она разбивается на доли по одной
        на каждый слот сессии, и каждая доля шифруется открытым ключом адресата: сервер
        получает нечитаемые конверты и сложить их в чью-то оценку не может. Во второй фазе
        вы расшифруете адресованные вам конверты и опубликуете сумму столбца — она не
        раскрывает ни одной отдельной оценки.
      </p>
    </>
  );
}
