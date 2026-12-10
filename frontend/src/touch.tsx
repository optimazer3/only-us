import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Me } from './api';
import { Icon } from './icons';
import { TouchArt } from './touch-art';
import './touch.css';

type Touch = {
  state: 'idle' | 'waiting' | 'connected';
  round_id: string | null;
  initiator_slot: number | null;
  viewer_slot: number;
  expires_at: string | null;
  server_now: string;
};
const queryKey = ['touch'];
const sixHours = 6 * 60 * 60 * 1000;
const withClock = (snapshot: Touch) => ({ ...snapshot, sampled: performance.now() });

export function TouchCard({ me }: { me: Me }) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => withClock(await api<Touch>('/touch', { signal })),
    refetchInterval: 30_000,
  });
  const card = useRef<HTMLElement>(null);
  const previous = useRef<Touch | undefined>(undefined);
  const key = useRef<string | undefined>(undefined);
  const [motion, setMotion] = useState('');
  const [now, setNow] = useState(() => performance.now());
  const touch = query.data;
  const change = useMutation({
    mutationFn: async (round: string | null) => withClock(await api<Touch>(round ? '/touch/cancel' : '/touch/tap', {
      method: 'POST', csrf: me.csrf_token, requestKey: round ? undefined : (key.current ??= crypto.randomUUID()),
      body: round ? { round_id: round } : undefined,
    })),
    onSuccess: result => {
      key.current = undefined;
      client.setQueryData(queryKey, result);
      void client.invalidateQueries({ queryKey: ['notifications'] });
    },
    onError: () => { void client.invalidateQueries({ queryKey }); },
  });
  useEffect(() => {
    const node = card.current;
    if (!node) return;
    let visible = false;
    const update = () => { node.dataset.paused = String(!visible || document.hidden); };
    const observer = new IntersectionObserver(([entry]) => { visible = entry?.isIntersecting ?? false; update(); });
    observer.observe(node);
    document.addEventListener('visibilitychange', update);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', update); };
  }, []);
  useEffect(() => {
    if (!touch) return;
    const last = previous.current;
    if (last && last.state !== touch.state) {
      setMotion(touch.state === 'connected' && last.round_id === touch.round_id ? 'match' :
        touch.state === 'waiting' ? 'first' : '');
    }
    previous.current = touch;
    if (!touch.expires_at) return;
    setNow(performance.now());
    const interval = setInterval(() => setNow(performance.now()), 1000);
    const remaining = Date.parse(touch.expires_at) - Date.parse(touch.server_now);
    const refresh = setTimeout(() => { void client.invalidateQueries({ queryKey }); }, Math.max(0, remaining) + 100);
    return () => { clearInterval(interval); clearTimeout(refresh); };
  }, [touch, client]);
  const state = touch?.state ?? 'idle';
  const connected = state === 'connected';
  const waiting = state === 'waiting';
  const mine = waiting && touch?.initiator_slot === touch?.viewer_slot;
  const remaining = connected && touch?.expires_at
    ? Math.max(0, Date.parse(touch.expires_at) - Date.parse(touch.server_now) - Math.max(0, now - touch.sampled)) : 0;
  const time = [Math.floor(remaining / 3_600_000), Math.floor(remaining / 60_000) % 60, Math.floor(remaining / 1000) % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
  const displayState = connected ? 'cooldown' : state;
  return <section className="together-live" ref={card} data-wave-state={displayState}>
    <div className="eyebrow">Маленький сигнал друг другу</div>
    <h3>На одной волне</h3>
    <p className="wave-description" role="status">{connected ? 'Ваши руки встретились. Побудьте рядом.' : waiting
      ? mine ? 'Твоя рука протянута. Осталось дождаться отклика.' : 'Тебе протянули руку. Ответь, когда захочешь.'
      : 'Одно касание вместо тысячи слов.'}</p>
    <div className={'touch-stage ' + displayState + ' ' + motion} data-side={touch?.initiator_slot === 2 ? 'right' : 'left'} aria-hidden="true">
      <TouchArt />
      <div className="touch-caption">{connected ? 'Даже на расстоянии — рядом' : waiting ? 'Одна рука ждёт другую' : 'Точка встречи'}</div>
    </div>
    <div className="wave-action">
      <button type="button" className="primary" data-act="wave" disabled={!touch || connected || mine || change.isPending}
        onClick={() => change.mutate(null)}>
        <Icon name={connected ? 'check' : 'spark'} /><span>{connected ? 'Вы рядом' : mine ? 'Ждём отклика' : waiting ? 'Ответить' : 'Коснуться'}</span>
      </button>
      <div className="wave-status">
        <time className="wave-timer">{time}</time>
        <span className="wave-hint">{query.error || change.error ? 'Связь прервалась' : connected ? 'до нового касания' : mine ? 'Можно отменить' : 'Один маленький жест'}</span>
      </div>
    </div>
    <div className="wave-progress" aria-hidden="true"><span style={{ transform: 'scaleX(' + Math.min(1, remaining / sixHours) + ')' }} /></div>
    <div className="wave-reset-row">
      <button type="button" className="tiny" disabled={!mine || !touch?.round_id || change.isPending}
        onClick={() => { if (touch?.round_id) change.mutate(touch.round_id); }}>Отменить ожидание</button>
    </div>
  </section>;
}
