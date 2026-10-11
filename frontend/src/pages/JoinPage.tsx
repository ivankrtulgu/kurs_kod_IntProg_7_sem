import { Link, useSearchParams } from 'react-router-dom';

import { JoinTokenHandler } from '../components/Lobby/JoinTokenHandler';

/** §6 `/join?lobby=<id>&token=…` — активация одноразового токена. */
export function JoinPage(): JSX.Element {
  const [params] = useSearchParams();
  const token = params.get('token');
  const raw = params.get('lobby');
  const lobbyId = raw !== null && /^\d+$/.test(raw) ? Number(raw) : null;

  return (
    <div className="stack">
      <p className="page-head__eyebrow">одноразовое приглашение</p>
      <JoinTokenHandler lobbyId={lobbyId} token={token} />
      <p className="hint" style={{ textAlign: 'center' }}>
        <Link to="/lobbies">К списку моих лобби</Link>
      </p>
    </div>
  );
}
