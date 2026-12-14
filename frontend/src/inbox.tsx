import { Fragment, useState } from 'react';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, type Me } from './api';
import { Failure, Pending, Sheet, localDate } from './components';
import { Icon, type IconName } from './icons';

type Notice = { id: string; kind: string; entity_id: string; incoming: boolean; actor_name: string | null; created_at: string; read_at: string | null };
type Inbox = { items: Notice[]; unread: number };
const time = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });
const heading = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long', year: 'numeric' });
const filters = { all: 'Все', new: 'Новые', incoming: 'От партнёра' };
type Filter = keyof typeof filters;
const titles: Record<string, [string, IconName]> = {
  hug: ['Объятие', 'heart'], miss: ['Скучаю', 'moon'], touch_wait: ['Приглашение к касанию', 'spark'],
  touch_match: ['Ваши руки встретились', 'spark'], question: ['Ответы на вопрос открыты', 'heart'],
  ritual: ['Ритуал дня готов', 'spark'], letter: ['Послание', 'letter'], meeting: ['Скоро встреча', 'calendar'],
  memory: ['Новый момент в фотодневнике', 'photo'],
  chat: ['Новое сообщение', 'chat'],
};

function useInbox(filter: Filter) {
  return useInfiniteQuery({
    queryKey: ['notifications', filter], initialPageParam: '',
    queryFn: ({ pageParam, signal }) => api<Inbox>('/notifications?filter=' + filter + (pageParam ? '&before=' + pageParam : ''), { signal }),
    getNextPageParam: page => page.items.length === 20 ? page.items.at(-1)?.id : undefined,
    refetchInterval: 30_000,
  });
}

function dayLabel(date: Date) {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const day = localDate(date);
  return day === localDate() ? 'Сегодня' : day === localDate(yesterday) ? 'Вчера' : heading.format(date);
}

function NoticeRow({ event, onOpen }: { event: Notice; onOpen?: () => void }) {
  const [title, icon] = titles[event.kind] ?? ['Событие', 'bell'];
  const date = new Date(event.created_at);
  const target = event.kind === 'chat' ? '/chat' : event.kind === 'letter' ? '/together?letter=' + event.entity_id
    : event.kind === 'memory' ? '/history?memory=' + event.entity_id + '#linked-memory'
      : event.kind === 'meeting' ? '/plans' : event.kind === 'question' ? '/together#question'
      : event.kind === 'ritual' ? '/together#ritual' : '/together';
  return <Link className="notice-row row" to={target} onClick={onOpen}>
    <span className="inbox-icon"><Icon name={icon} /></span>
    <span className="grow">
      <strong>{title}</strong>
      <span className="sub block">{event.incoming ? event.actor_name ?? 'Входящее' : 'Исходящее'}</span>
    </span>
    {event.incoming && !event.read_at && <span className="notice-dot" aria-label="Новое" />}
    <time className="sub" dateTime={event.created_at} title={heading.format(date) + ' · ' + time.format(date)}>{time.format(date)}</time>
  </Link>;
}

export function InboxButton({ me }: { me: Me }) {
  const [opened, setOpened] = useState(false);
  const all = useInbox('all');
  const unread = all.data?.pages[0]?.unread ?? 0;
  return <>
    <button className="bell" type="button" aria-label={unread ? 'Уведомления, новых: ' + unread : 'Уведомления'}
      onClick={() => setOpened(true)}><Icon name="bell" />{unread > 0 && <span className="bell-count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}</button>
    {opened && <InboxPanel me={me} close={() => setOpened(false)} />}
  </>;
}

function InboxPanel({ me, close }: { me: Me; close: () => void }) {
  const client = useQueryClient();
  const [filter, setFilter] = useState<Filter>('all');
  const query = useInbox(filter);
  const mark = useMutation({
    mutationFn: (id: string | null) => api('/notifications/read', {
      method: 'POST', csrf: me.csrf_token, body: id ? { ids: [id] } : { all: true },
    }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['notifications'] }),
  });
  const rows = query.data?.pages.flatMap(page => page.items) ?? [];
  const unread = query.data?.pages[0]?.unread;
  return <Sheet title="Уведомления" close={close}>
    <div className="seg" aria-label="Фильтр событий">{Object.entries(filters).map(([id, label]) =>
      <button value={id} type="button" key={id} aria-pressed={id === filter} onClick={() => setFilter(id as Filter)}>{label}</button>)}</div>
    {!!unread && <button className="tiny" type="button" disabled={mark.isPending} onClick={() => mark.mutate(null)}>Отметить все прочитанными</button>}
    {query.isPending && <Pending />}
    {query.error && <Failure error={query.error} retry={query.refetch} />}
    {mark.error && <Failure error={mark.error} />}
    {query.data && !rows.length && <p className="sub">Событий пока нет.</p>}
    {rows.map((event, index) => {
      const current = new Date(event.created_at);
      const previous = rows[index - 1];
      const showDate = !previous || localDate(current) !== localDate(new Date(previous.created_at));
      return <Fragment key={event.id}>
        {showDate && <h3 className="notice-day">{dayLabel(current)}</h3>}
        <NoticeRow event={event} onOpen={() => {
          if (event.incoming && !event.read_at) mark.mutate(event.id);
          close();
        }} />
      </Fragment>;
    })}
    {query.hasNextPage && <button className="secondary" type="button" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>Ещё события</button>}
  </Sheet>;
}

export function LatestNotice({ me }: { me: Me }) {
  const client = useQueryClient();
  const query = useInbox('incoming');
  const event = query.data?.pages[0]?.items[0];
  const mark = useMutation({
    mutationFn: (id: string) => api('/notifications/read', { method: 'POST', csrf: me.csrf_token, body: { ids: [id] } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['notifications'] }),
  });
  return event && <section className="latest">
    <div className="eyebrow">Последнее от партнёра</div>
    <NoticeRow event={event} onOpen={() => { if (!event.read_at) mark.mutate(event.id); }} />
  </section>;
}
