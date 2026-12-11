import { useId, useLayoutEffect, useRef, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

export function Brand({ children }: { children?: ReactNode }) {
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
      {children}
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

export function Avatar({ name, partner = false, media }: { name: string; partner?: boolean; media?: string | null }) {
  const initial = Array.from(name)[0]?.toLocaleUpperCase('ru');
  return <span className={partner ? 'avatar partner' : 'avatar'} aria-hidden="true">
    {media ? <img src={photoUrl(media)} alt="" /> : initial}
  </span>;
}

export function photoUrl(id: string, thumbnail = true) {
  return '/api/v1/media/' + encodeURIComponent(id) + (thumbnail ? '/thumb' : '');
}

export function Sheet({ title, children, close, fullscreen = false }: { title: string; children: ReactNode; close: () => void; fullscreen?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { dialog?.close(); };
  }, []);
  function dismiss() {
    const dialog = ref.current;
    if (!dialog?.open || dialog.hasAttribute('data-closing')) return;
    const style = getComputedStyle(dialog);
    dialog.style.setProperty('--sheet-exit-opacity', style.opacity);
    dialog.style.setProperty('--sheet-exit-transform', style.transform);
    dialog.setAttribute('data-closing', '');
    const finish = () => {
      if (!dialog.open) return;
      dialog.close();
      close();
    };
    const animations = dialog.getAnimations();
    if (animations.length) void Promise.allSettled(animations.map(animation => animation.finished)).then(finish);
    else finish();
  }
  return (
    <dialog ref={ref} className={fullscreen ? 'sheet fullscreen' : 'sheet'} aria-labelledby={titleId} onCancel={event => {
      event.preventDefault();
      dismiss();
    }}>
      <header className="row sheet-heading">
        <h2 className="grow" id={titleId}>{title}</h2>
        <button type="button" className="icon-btn" onClick={dismiss} aria-label="Закрыть">
          <svg className="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function localDate(date = new Date(), timeZone?: string) {
  return new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeZone }).format(date);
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
