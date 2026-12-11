import { StrictMode, useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type CSSProperties, type ReactNode, type TouchEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { LazyMotion } from 'motion/react';
import {
  createBrowserRouter, Navigate, NavLink, Link, Outlet, RouterProvider, ScrollRestoration,
  matchPath, useLocation, useNavigate, useOutletContext,
} from 'react-router-dom';
import { Login, Registration } from './auth';
import type { Me } from './api';
import { Brand, Failure, Heading, Pending } from './components';
import { coupleQuery, meQuery, sessionsQuery } from './data';
import { Home } from './home';
import { History, memoriesQuery } from './history';
import { InboxButton } from './inbox';
import { Icon, type IconName } from './icons';
import { Profile, Setup } from './profile';
import { eventsQuery, Plans, wishesQuery } from './plans';
import { PwaStatus, PwaStatusProvider } from './pwa';
import { Together } from './together';
import { useRealtime } from './live';
import './styles.css';

const tabs: { path: string; label: string; icon: IconName }[] = [
  { path: '/', label: 'Главная', icon: 'home' },
  { path: '/history', label: 'История', icon: 'photo' },
  { path: '/together', label: 'Вместе', icon: 'heart' },
  { path: '/plans', label: 'Планы', icon: 'calendar' },
  { path: '/profile', label: 'Профиль', icon: 'user' },
];

const client = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: 15_000 },
    mutations: { retry: false, networkMode: 'always' },
  },
});
const motionFeatures = () => import('./motion-features').then(module => module.default);

const lightPreference = matchMedia('(prefers-color-scheme: light)');

function subscribeToColorScheme(update: () => void) {
  lightPreference.addEventListener('change', update);
  return () => lightPreference.removeEventListener('change', update);
}

function PageShell({ me, children }: { me?: Me | null; children: ReactNode }) {
  return <div className="shell">
    <Brand>{me && <InboxButton me={me} />}</Brand>
    <PwaStatus />
    {children}
  </div>;
}

function PageLayout() {
  const me = useOutletContext<Me | null>();
  return <main><PageShell me={me}><Outlet context={me} /></PageShell></main>;
}

function Root() {
  const me = useQuery(meQuery);
  useRealtime(me.data?.csrf_token);
  useEffect(() => {
    if (me.data !== null) return;
    client.removeQueries({ predicate: query => query.queryKey[0] !== 'me' });
    client.getMutationCache().clear();
  }, [me.data]);
  const systemLight = useSyncExternalStore(subscribeToColorScheme, () => lightPreference.matches);
  const setting = me.data?.theme ?? 'system';
  const theme = setting === 'system' ? (systemLight ? 'light' : 'dark') : setting;
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const notice = me.isPending ? <Pending /> : me.error ? <Failure error={me.error} retry={me.refetch} /> : null;
  return (
    <PwaStatusProvider>
      {notice
        ? <main><PageShell>{notice}</PageShell></main>
        : <Outlet context={me.data} />}
      <ScrollRestoration getKey={location => location.pathname} />
    </PwaStatusProvider>
  );
}

function LoginRoute() {
  const me = useOutletContext<Me | null>();
  const { state } = useLocation();
  const target = typeof state?.target === 'string' && [...tabs.map(tab => tab.path), '/setup'].includes(state.target.split(/[?#]/)[0]!)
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
  const { pathname, search, hash } = useLocation();
  if (!me) return <Navigate to="/login" state={{ target: pathname + search + hash }} replace />;
  return <Outlet context={me} />;
}

function TabLayout() {
  const me = useOutletContext<Me>();
  const { pathname, hash } = useLocation();
  const navigate = useNavigate();
  const tabIndex = tabs.findIndex(tab => matchPath(tab.path, pathname));
  const scroller = useRef<HTMLElement>(null);
  const positions = useRef(new Map<number, number>());
  const restoredScroller = useRef<HTMLElement>(null);
  const tabTouch = useRef<{ id: number; x: number; y: number } | undefined>(undefined);
  const attachScroller = useCallback((element: HTMLElement | null) => {
    scroller.current = element;
    if (!element) return;
    return () => {
      positions.current.set(tabIndex, element.scrollTop);
      scroller.current = null;
      restoredScroller.current = null;
    };
  }, [tabIndex]);
  useEffect(() => {
    // Let the first screen load before warming the photo journal.
    const timer = setTimeout(() => {
      if (!document.hidden && navigator.onLine) void client.prefetchInfiniteQuery(memoriesQuery);
    }, 750);
    return () => clearTimeout(timer);
  }, []);

  function prepareTab(path: string) {
    if (path === pathname || !navigator.onLine) return;
    switch (path) {
      case '/history':
        void client.prefetchInfiniteQuery(memoriesQuery);
        break;
      case '/plans':
        void client.prefetchQuery(eventsQuery(new Date()));
        void client.prefetchQuery(wishesQuery);
        break;
      case '/profile':
        void client.prefetchQuery(sessionsQuery);
        break;
      case '/':
      case '/together':
        void client.prefetchQuery(coupleQuery);
        break;
    }
  }

  function startTabTouch(event: TouchEvent<HTMLAnchorElement>) {
    const point = event.touches.length === 1 ? event.touches[0] : undefined;
    tabTouch.current = point && { id: point.identifier, x: point.clientX, y: point.clientY };
  }

  function finishTabTouch(event: TouchEvent<HTMLAnchorElement>, path: string) {
    const start = tabTouch.current;
    tabTouch.current = undefined;
    const end = event.changedTouches[0];
    if (!start || !end || event.touches.length || start.id !== end.identifier ||
      Math.hypot(end.clientX - start.x, end.clientY - start.y) > 10) return;
    // Handle a tap even if Safari suppresses the follow-up click during momentum scrolling.
    if (event.cancelable) event.preventDefault();
    if (path !== pathname) void navigate(path, { flushSync: true });
  }

  useLayoutEffect(() => {
    const scroll = scroller.current;
    if (!scroll) return;
    const newTab = restoredScroller.current !== scroll;
    restoredScroller.current = scroll;
    if (!newTab && !hash) return;
    const saved = newTab ? positions.current.get(tabIndex) ?? 0 : scroll.scrollTop;
    const restore = () => {
      const anchor = hash && document.getElementById(hash.slice(1));
      if (anchor && scroll.contains(anchor)) {
        anchor.scrollIntoView({ behavior: 'instant', block: 'start' });
        return true;
      }
      scroll.scrollTo({ top: saved, behavior: 'instant' });
      return !hash && Math.abs(scroll.scrollTop - saved) < 1;
    };
    if (restore()) return;

    // A data-backed section can grow after the route has already rendered.
    const lifetime = new AbortController();
    const observer = new ResizeObserver(() => { if (restore()) stop(); });
    function stop() {
      observer.disconnect();
      lifetime.abort();
    }
    observer.observe(scroll.firstElementChild!);
    for (const event of ['pointerdown', 'wheel', 'keydown']) {
      scroll.addEventListener(event, stop, { signal: lifetime.signal });
    }
    return stop;
  }, [tabIndex, hash]);

  return (
    <div className="tab-layout">
      {/* Safari can carry an active scroll into new content when it shares the same element. */}
      <main className="tab-scroll" key={tabIndex} ref={attachScroller} tabIndex={0}>
        <PageShell me={me}>
          <div className="tab-content">
            <Outlet context={me} />
          </div>
        </PageShell>
      </main>
      <nav className="nav" aria-label="Основная навигация" style={{ '--tab': tabIndex } as CSSProperties}>
        <span className="nav-indicator" aria-hidden="true" />
        {tabs.map(tab => <NavLink key={tab.path} to={tab.path} end
          onPointerEnter={() => prepareTab(tab.path)} onFocus={() => prepareTab(tab.path)}
          onTouchStart={startTabTouch} onTouchCancel={() => { tabTouch.current = undefined; }}
          onTouchEnd={event => finishTabTouch(event, tab.path)}>
          <Icon name={tab.icon} /><span>{tab.label}</span>
        </NavLink>)}
      </nav>
    </div>
  );
}

const router = createBrowserRouter([{
  element: <Root />,
  children: [
    {
      element: <PageLayout />,
      children: [
        { path: '/login', element: <LoginRoute /> },
        { path: '/register', element: <RegisterRoute /> },
        { path: '/invite', element: <InviteRoute /> },
        { path: '*', element: <><Heading title="Страница не найдена" /><Link className="tiny" to="/">На главную</Link></> },
      ],
    },
    {
      element: <Private />,
      children: [
        {
          element: <PageLayout />,
          children: [{ path: '/setup', Component: () => <Setup me={useOutletContext<Me>()} /> }],
        },
        {
          element: <TabLayout />,
          children: [
            { index: true, Component: () => <Home me={useOutletContext<Me>()} /> },
            { path: '/history', Component: () => <History me={useOutletContext<Me>()} /> },
            { path: '/together', Component: () => <Together me={useOutletContext<Me>()} /> },
            { path: '/plans', Component: () => <Plans me={useOutletContext<Me>()} /> },
            { path: '/profile', Component: () => <Profile me={useOutletContext<Me>()} /> },
          ],
        },
      ],
    },
  ],
}]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><QueryClientProvider client={client}><LazyMotion features={motionFeatures} strict>
    <RouterProvider router={router} />
  </LazyMotion></QueryClientProvider></StrictMode>,
);
