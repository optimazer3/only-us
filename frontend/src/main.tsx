import { StrictMode, useEffect, useRef, useSyncExternalStore, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'motion/react';
import {
  createBrowserRouter, Navigate, NavLink, Link, Outlet, RouterProvider, ScrollRestoration,
  useLocation, useOutletContext,
} from 'react-router-dom';
import { Login, Registration } from './auth';
import type { Me } from './api';
import { Brand, Failure, Heading, Pending } from './components';
import { coupleQuery, meQuery } from './data';
import { Home } from './home';
import { Icon, type IconName } from './icons';
import { Profile, Setup } from './profile';
import './styles.css';

const tabs: { path: string; label: string; icon: IconName }[] = [
  { path: '/', label: 'Главная', icon: 'home' },
  { path: '/history', label: 'История', icon: 'photo' },
  { path: '/together', label: 'Вместе', icon: 'heart' },
  { path: '/plans', label: 'Планы', icon: 'calendar' },
  { path: '/profile', label: 'Профиль', icon: 'user' },
];

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 15_000 }, mutations: { retry: false } },
});

const lightPreference = matchMedia('(prefers-color-scheme: light)');

function subscribeToColorScheme(update: () => void) {
  lightPreference.addEventListener('change', update);
  return () => lightPreference.removeEventListener('change', update);
}

function Root() {
  const me = useQuery(meQuery);
  const systemLight = useSyncExternalStore(subscribeToColorScheme, () => lightPreference.matches);
  const setting = me.data?.theme ?? 'system';
  const theme = setting === 'system' ? (systemLight ? 'light' : 'dark') : setting;
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  return (
    <>
      <main className="shell">
        <Brand />
        {me.isPending ? <Pending /> : me.error ? <Failure error={me.error} retry={me.refetch} /> : <Outlet context={me.data} />}
      </main>
      <ScrollRestoration getKey={location => location.pathname} />
    </>
  );
}

function LoginRoute() {
  const me = useOutletContext<Me | null>();
  const { state } = useLocation();
  const target = typeof state?.target === 'string' && [...tabs.map(tab => tab.path), '/setup'].includes(state.target)
    ? state.target : '/';
  return me ? <Navigate to={target} replace /> : <Login target={target} />;
}

function InviteRoute() {
  const me = useOutletContext<Me | null>();
  return me ?
    <><Heading title="Приглашение">Чтобы принять приглашение, выйдите из текущего аккаунта.</Heading>
      <Link className="tiny" to="/profile">Открыть профиль</Link></> :
    <Registration kind="partner" />;
}

function RegisterRoute() {
  const me = useOutletContext<Me | null>();
  return me ? <Navigate to="/" replace /> : <Registration kind="first" />;
}

function Private() {
  const me = useOutletContext<Me | null>();
  const { pathname } = useLocation();
  if (!me) return <Navigate to="/login" state={{ target: pathname }} replace />;
  return <Outlet context={me} />;
}

function TabLayout() {
  const me = useOutletContext<Me>();
  const { pathname } = useLocation();
  const reduced = useReducedMotion();
  const previousPath = useRef(pathname);
  const tabIndex = tabs.findIndex(tab => tab.path === pathname);
  const previous = tabs.findIndex(tab => tab.path === previousPath.current);
  useEffect(() => { previousPath.current = pathname; }, [pathname]);
  const direction = tabIndex >= previous ? 1 : -1;
  return (
    <>
      <motion.div className="tab-content" key={pathname}
        initial={reduced ? false : { opacity: 0, x: 8 * direction }}
        animate={{ opacity: 1, x: 0 }}
        transition={{ duration: .32, ease: [.2, .8, .2, 1] }}>
        <Outlet context={me} />
      </motion.div>
      <nav className="nav" aria-label="Основная навигация" style={{ '--tab': tabIndex } as CSSProperties}>
        <span className="nav-indicator" aria-hidden="true" />
        {tabs.map(tab => <NavLink key={tab.path} to={tab.path} end>
          <Icon name={tab.icon} /><span>{tab.label}</span>
        </NavLink>)}
      </nav>
    </>
  );
}

function History() {
  return (
    <>
      <header className="journal-head">
        <h1>История,<br />которую <em>пишем мы.</em></h1>
        <p className="sub">Моменты, к которым хочется возвращаться.</p>
      </header>
      <h2 className="section-title">Фотодневник</h2>
      <p className="sub empty">Здесь будут ваши воспоминания.</p>
    </>
  );
}

function Together() {
  const couple = useQuery(coupleQuery);
  return (
    <>
      <Heading title="Ближе.">Даже когда мы далеко друг от друга.</Heading>
      {couple.isPending && <Pending />}
      {couple.error && <Failure error={couple.error} retry={couple.refetch} />}
      {couple.data?.partner_name && <div className="card">Вы и {couple.data.partner_name} подключены.</div>}
      {couple.data && !couple.data.partner_name && <Link className="primary" to="/setup">Пригласить партнёра</Link>}
    </>
  );
}

function Plans() {
  return (
    <>
      <Heading title="Впереди — мы.">Всё, что ждёт нас впереди.</Heading>
      <div className="next-meeting row">
        <span className="circle"><Icon name="calendar" /></span>
        <span className="grow">Следующая встреча<span className="sub block">Дата пока не назначена</span></span>
      </div>
    </>
  );
}

const router = createBrowserRouter([{
  element: <Root />,
  children: [
    { path: '/login', element: <LoginRoute /> },
    { path: '/register', element: <RegisterRoute /> },
    { path: '/invite', element: <InviteRoute /> },
    {
      element: <Private />,
      children: [
        { path: '/setup', Component: () => <Setup me={useOutletContext<Me>()} /> },
        {
          element: <TabLayout />,
          children: [
            { index: true, Component: () => <Home me={useOutletContext<Me>()} /> },
            { path: '/history', element: <History /> },
            { path: '/together', element: <Together /> },
            { path: '/plans', element: <Plans /> },
            { path: '/profile', Component: () => <Profile me={useOutletContext<Me>()} /> },
          ],
        },
      ],
    },
    { path: '*', element: <><Heading title="Страница не найдена" /><Link className="tiny" to="/">На главную</Link></> },
  ],
}]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider></StrictMode>,
);
