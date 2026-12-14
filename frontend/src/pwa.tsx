import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

const Status = createContext<ReactNode>(null);

export function PwaStatus() {
  return useContext(Status);
}

export function PwaStatusProvider({ children }: { children: ReactNode }) {
  const [online, setOnline] = useState(navigator.onLine);
  const [update, setUpdate] = useState<ServiceWorker>();
  const [destination, setDestination] = useState<string>();
  useEffect(() => {
    const connection = () => setOnline(navigator.onLine);
    addEventListener('online', connection);
    addEventListener('offline', connection);
    return () => { removeEventListener('online', connection); removeEventListener('offline', connection); };
  }, []);
  useEffect(() => {
    if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
    let active = true;
    let registration: ServiceWorkerRegistration | undefined;
    const message = (event: MessageEvent) => {
      if (event.data?.type === 'notification-link' && /^\/(together|plans|history|chat)([?#]|$)/.test(event.data.target)) {
        setDestination(event.data.target);
      }
    };
    const inspect = () => { if (active && registration?.waiting && navigator.serviceWorker.controller) setUpdate(registration.waiting); };
    const installing = () => registration?.installing?.addEventListener('statechange', inspect, { signal: lifetime.signal });
    const lifetime = new AbortController();
    navigator.serviceWorker.addEventListener('message', message, { signal: lifetime.signal });
    void navigator.serviceWorker.register('/sw.js').then(result => {
      if (!active) return;
      registration = result;
      registration.addEventListener('updatefound', installing, { signal: lifetime.signal });
      installing();
      inspect();
    }).catch(() => undefined);
    return () => { active = false; lifetime.abort(); };
  }, []);
  const status = <>
    {!online && <p className="network-status" role="status">Нет связи. Отправка станет доступна после подключения.</p>}
    {update && <div className="row network-status"><span className="grow">Доступна новая версия</span>
      <button className="tiny" type="button" onClick={() => {
        if (!confirm('Обновить страницу? Несохранённые изменения могут потеряться.')) return;
        navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
        update.postMessage('ACTIVATE_UPDATE');
      }}>Обновить</button>
    </div>}
    {destination && <div className="row network-status"><span className="grow">Новое событие</span>
      <Link to={destination} className="tiny" onClick={() => setDestination(undefined)}>Открыть</Link>
      <button className="tiny" type="button" onClick={() => setDestination(undefined)}>Закрыть</button>
    </div>}
  </>;
  return <Status.Provider value={status}>{children}</Status.Provider>;
}
