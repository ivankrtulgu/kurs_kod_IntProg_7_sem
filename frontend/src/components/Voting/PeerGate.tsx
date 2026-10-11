/**
 * Барьер входа: слоты без публичного ключа.
 *
 * Пока ключ не опубликован хоть одним участником, шифровать нельзя — соль
 * контекста считается по набору ключей всех N слотов, и шифротекст, сделанный под
 * неполный набор, не расшифруется никогда. Поэтому эксперту показывается не
 * абстрактное «ожидание», а список конкретных людей, без которых голос нельзя
 * отправить: по именам видно, кого звать.
 *
 * Отдельно проговаривается, что список нельзя обойти — иначе кнопка «пропустить»
 * выглядела бы как возможность голосовать в одиночку, что ломает соль контекста.
 */

import type { PeerSlot } from '../../smpc/protocol';

export function PeerGate({
  missing,
  peers,
  busy,
  connected,
  onReload,
}: {
  missing: readonly PeerSlot[];
  peers: readonly PeerSlot[];
  busy: boolean;
  connected: boolean;
  onReload: () => void;
}): JSX.Element {
  const published = peers.length - missing.length;
  const ratio = peers.length === 0 ? 0 : published / peers.length;

  return (
    <section className="card stack" aria-labelledby="peer-gate-title">
      <div className="card__head stack stack--tight">
        <span className="caps">этап 0 · ключи</span>
        <h2 id="peer-gate-title" style={{ fontSize: 'var(--t-lg)' }}>
          Ждём публичные ключи остальных
        </h2>
      </div>

      <p className="hint">
        Каждый эксперт один раз генерирует пару ключей у себя в браузере и публикует
        только открытый ключ. Пока собраны не все, оценку отправить нельзя: соль
        шифрования считается по набору ключей всей сессии, и конверт, сделанный под
        неполный набор, не расшифруется уже никогда.
      </p>

      <div className="stack stack--tight">
        <div className="lobby-card__foot">
          <span className="num small">
            {published} / {peers.length}
          </span>
          <div className={`meter${ratio >= 1 ? ' meter--done' : ''}`}>
            <div className="meter__fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
          </div>
        </div>

        {missing.length === 0 ? (
          <p className="hint">Все ключи собраны.</p>
        ) : (
          <ul
            className="stack stack--tight"
            style={{ listStyle: 'none', margin: 0, padding: 0 }}
            aria-label="Кого ещё ждём"
          >
            {missing.map((peer) => (
              <li key={peer.slotIndex} className="edit-row" style={{ padding: 'var(--s-2) var(--s-3)' }}>
                <span className="badge badge--warn">слот {peer.slotIndex}</span>
                <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>
                  {peer.username}
                </span>
                <span className="hint">не опубликовал ключ</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {!connected ? (
        <p className="hint">
          Канал обновлений сейчас не подключён, список обновляется опросом раз в несколько секунд.
        </p>
      ) : null}

      <div className="btn-row">
        <button type="button" className="btn btn--ghost" onClick={onReload} disabled={busy}>
          Обновить список
        </button>
        {busy ? <span className="hint">загружаем…</span> : null}
      </div>
    </section>
  );
}
