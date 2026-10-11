import { CreateLobbyForm } from '../components/Lobby/CreateLobbyForm';

export function CreateLobbyPage(): JSX.Element {
  return (
    <div className="stack">
      <header className="page-head">
        <div>
          <p className="page-head__eyebrow">новая сессия</p>
          <h1>Создать лобби</h1>
          <p className="lede" style={{ marginTop: 'var(--s-2)' }}>
            Вы задаёте альтернативы и порог завершения. Каждому приглашённому эксперту будет выдан
            одноразовый токен — по нему он один раз войдёт в лобби.
          </p>
        </div>
      </header>
      <CreateLobbyForm />
    </div>
  );
}
