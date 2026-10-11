import { Link } from 'react-router-dom';

export function NotFoundPage(): JSX.Element {
  return (
    <div className="deny">
      <div className="deny__mark" aria-hidden="true">
        404
      </div>
      <h2>Такой страницы нет</h2>
      <p className="lede" style={{ margin: 'var(--s-3) auto 0' }}>
        Возможно, ссылка устарела или в ней опечатка.
      </p>
      <p className="hint" style={{ marginTop: 'var(--s-4)' }}>
        <Link to="/lobbies">К списку лобби</Link>
      </p>
    </div>
  );
}
