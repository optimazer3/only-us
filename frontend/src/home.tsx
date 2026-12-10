import { useEffect, useRef, type CSSProperties } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, type Couple, type Me } from './api';
import { Avatar, Failure, Pending } from './components';
import { coupleQuery } from './data';
import { Icon } from './icons';
import { MeetingBanner } from './plans';
import { LatestNotice } from './inbox';
import { QuestionCard, SignalActions } from './together';
import { TouchCard } from './touch';
import { LatestMemory } from './history';

const seenFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });

const pluralRules = new Intl.PluralRules('ru');
const heartShape = 'M20.8 9.1c0 4.3-5.3 7.7-8.8 10.3C8.5 16.8 3.2 13.4 3.2 9.1A4.6 4.6 0 0 1 12 7.2a4.6 4.6 0 0 1 8.8 1.9Z';
const hearts = [
  { x: 12, y: 9, size: 12, color: '#577762', alpha: .42, duration: 13, delay: -4, sway: 8, end: 2 },
  { x: 35, y: 15, size: 9, color: '#b4766e', alpha: .48, duration: 15, delay: -10, sway: -8, end: 5, solid: true },
  { x: 52, y: 8, size: 15, color: '#b4766e', alpha: .56, duration: 12, delay: -1, sway: 10, end: -3 },
  { x: 72, y: 12, size: 10, color: '#577762', alpha: .38, duration: 17, delay: -8, sway: -5, end: 7 },
  { x: 88, y: 24, size: 8, color: '#b4766e', alpha: .47, duration: 14, delay: -12, sway: -9, end: -15, solid: true },
];
const specks = [
  { x: 23, y: 63, duration: 11, delay: -2 },
  { x: 79, y: 45, duration: 14, delay: -6 },
  { x: 62, y: 95, duration: 12, delay: -9 },
];

export function Home({ me }: { me: Me }) {
  const couple = useQuery(coupleQuery);
  const presence = useQuery({
    queryKey: ['presence'],
    queryFn: ({ signal }) => api<{ online: boolean; last_seen_at: string | null } | null>('/presence', { signal }),
    enabled: Boolean(couple.data?.partner_name),
    refetchInterval: 30_000,
  });
  let status = 'Статус недоступен';
  if (!presence.error && navigator.onLine && presence.data) {
    status = presence.data.online ? 'В сети сейчас'
      : presence.data.last_seen_at ? `Последняя активность · ${seenFormat.format(new Date(presence.data.last_seen_at))}` : 'Пока без активности';
  }
  const date = couple.data ? new Date(couple.data.server_now) : new Date();
  const formattedDate = new Intl.DateTimeFormat('ru', {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: couple.data?.timezone,
  }).format(date);
  return (
    <>
      <div className="home-date">{formattedDate}</div>
      <header className="home-greeting">
        <h1>Хорошо, что<br />есть <em>мы.</em></h1>
        {couple.isPending && <Pending />}
        {couple.error && <Failure error={couple.error} retry={couple.refetch} />}
        {couple.data && (
          couple.data.partner_name ?
            <div className="presence-strip row">
              <Avatar name={couple.data.partner_name} media={couple.data.partner_avatar} partner />
              <div className="grow">
                <strong>{couple.data.partner_name}</strong>
                <span className="sub block">{status}</span>
              </div>
              {presence.data?.online && !presence.error && navigator.onLine && <span className="online-dot" aria-hidden="true" />}
            </div> :
            <Link className="presence-strip row text-link" to="/setup">
              <Icon name="user" />
              <span className="grow">Пригласить партнёра</span>
              <Icon name="chevron" />
            </Link>
        )}
      </header>
      {couple.data && <Story me={me} couple={couple.data} />}
      <MeetingBanner />
      {couple.data?.partner_name && <>
        <h2 className="section-title">Быстрые действия</h2>
        <SignalActions me={me} quick />
        <h2 className="section-title">Чувствовать друг друга</h2>
        <TouchCard me={me} />
        <LatestNotice me={me} />
        <QuestionCard me={me} />
      </>}
      <LatestMemory />
    </>
  );
}

function Story({ me, couple }: { me: Me; couple: Couple }) {
  const heroRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const hero = heroRef.current;
    if (!hero) return;
    let visible = false;
    const update = () => { hero.dataset.paused = String(!visible || document.hidden); };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      update();
    });
    update();
    observer.observe(hero);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  const days = couple.days_together;
  const category = days === null ? 'other' : pluralRules.select(days);
  const unit = category === 'one' ? 'день' : category === 'few' ? 'дня' : 'дней';
  return (
    <section className="hero" aria-label="Наша история" ref={heroRef}>
      <div className="eyebrow">{couple.title || 'Наша история'}</div>
      <StoryArt />
      {days === null ?
        <Link className="hero-setup text-link" to="/setup">Указать дату начала</Link> :
        <>
          <div className="hero-title">Мы вместе</div>
          <div className="number" data-long={String(days).length > 3}>{days}</div>
          <div className="days-label">{unit} рядом</div>
        </>
      }
      <div className="hero-foot">
        {days !== null && <span className="sub grow">И это только начало.</span>}
        <div className="avatars">
          <Avatar name={me.display_name} media={me.avatar_media_id} />
          {couple.partner_name && <Avatar name={couple.partner_name} media={couple.partner_avatar} partner />}
        </div>
        {couple.partner_name && <SignalActions me={me} compact />}
      </div>
    </section>
  );
}

function StoryArt() {
  return (
    <>
      <svg className="orbit" viewBox="0 0 180 157" aria-hidden="true">
        <g className="orbit-stage">
          <ellipse className="orbit-line" cx="93" cy="78" rx="78" ry="42" transform="rotate(-37 93 78)" />
          <ellipse className="orbit-line" cx="93" cy="78" rx="78" ry="42" transform="rotate(37 93 78)" />
          <path d="M21 112C53 72 125 86 165 44" />
          <circle className="orb-a" cx="36" cy="38" r="8" />
          <circle className="orb-b" cx="148" cy="112" r="11" />
          <path className="orbit-heart" d="M93 89C88 85 77 78 77 69a8 8 0 0 1 16-2 8 8 0 0 1 16 2c0 9-11 16-16 20Z" />
        </g>
      </svg>
      <div className="ambient-field" aria-hidden="true">
        {hearts.map(heart => <svg
          key={heart.x}
          className={heart.solid ? 'ambient-heart solid' : 'ambient-heart'}
          viewBox="0 0 24 24"
          style={{
            left: heart.x + '%', bottom: heart.y, width: heart.size, height: heart.size, color: heart.color,
            '--alpha': heart.alpha, '--time': heart.duration + 's', '--delay': heart.delay + 's',
            '--sway': heart.sway + 'px', '--end': heart.end + 'px',
          } as CSSProperties}
        ><path d={heartShape} /></svg>)}
        {specks.map(speck => <span className="ambient-speck" key={speck.x} style={{
          left: speck.x + '%', bottom: speck.y, '--time': speck.duration + 's', '--delay': speck.delay + 's',
        } as CSSProperties} />)}
      </div>
    </>
  );
}
