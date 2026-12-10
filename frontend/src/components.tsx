import { useId, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

export function Brand() {
  return (
    <header className="top">
      <Link to="/" className="brand" aria-label="Only Us, главная">
        <svg className="brandmark" viewBox="0 0 32 32" fill="none" aria-hidden="true">
          <ellipse cx="12" cy="16" rx="8" ry="10" transform="rotate(-35 12 16)" stroke="currentColor" strokeWidth="2.3" />
          <ellipse cx="20" cy="16" rx="8" ry="10" transform="rotate(35 20 16)" stroke="currentColor" strokeWidth="2.3" />
        </svg>
        <span>
          <span className="wordmark">only us</span>
          <span className="brand-sub">Пространство для двоих</span>
        </span>
      </Link>
    </header>
  );
}

export function Heading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="page-head">
      <h1 className="page-title">{title}</h1>
      {children && <div className="sub">{children}</div>}
    </header>
  );
}

export function Pending() {
  return <p className="sub" role="status">Загрузка…</p>;
}

export function Failure({ error, retry }: { error: Error; retry?: () => unknown }) {
  return (
    <div className="failure" role="alert">
      <p>{error.message}</p>
      {retry && <button className="secondary" onClick={retry}>Повторить</button>}
    </div>
  );
}

export function Avatar({ name, partner = false }: { name: string; partner?: boolean }) {
  const initial = Array.from(name)[0]?.toLocaleUpperCase('ru');
  return <span className={partner ? 'avatar partner' : 'avatar'} aria-hidden="true">{initial}</span>;
}

export function Consent() {
  const id = useId();
  return (
    <div className="consent">
      <p className="sub" id={id}>
        Участники пары видят присутствие друг друга внутри Only Us. Личные данные хранятся на сервере,
        к ним может получить доступ его администратор.
      </p>
      <label className="checkbox">
        <input type="checkbox" name="consent" required aria-describedby={id} />
        Я понимаю и согласен(на)
      </label>
    </div>
  );
}

export function submitForm(handler: (data: FormData) => void) {
  return (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    handler(new FormData(event.currentTarget));
  };
}

export function field(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === 'string' ? value : '';
}
