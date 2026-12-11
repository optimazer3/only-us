import { useEffect, useMemo, useRef, useState } from 'react';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, type Me } from './api';
import { Failure, Heading, Pending, Sheet, field, localDate, submitForm } from './components';
import { Icon } from './icons';

interface EventItem {
  id: string;
  title: string;
  kind: 'meeting' | 'event';
  starts_at: string;
  ends_at: string | null;
  timezone: string;
  place: string;
  notes: string;
  version: number;
}

interface Wish {
  id: string;
  title: string;
  category: string;
  done_at: string | null;
  version: number;
}

const dateTime = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });
const monthFormat = new Intl.DateTimeFormat('ru', { month: 'long', year: 'numeric' });
const calendarDate = new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short' });
const calendarLabel = new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long' });
const nextMeeting = queryOptions({
  queryKey: ['meeting'],
  queryFn: async ({ signal }) => ({
    ...await api<{ meeting: EventItem | null; server_now: string }>('/events/next', { signal }),
    sampled: performance.now(),
  }),
  refetchInterval: 30_000,
});
export const wishesQuery = queryOptions({
  queryKey: ['wishes'],
  queryFn: ({ signal }) => api<Wish[]>('/wishes', { signal }),
});

export function eventsQuery(date: Date) {
  const month = new Date(date.getFullYear(), date.getMonth(), 1);
  const next = new Date(date.getFullYear(), date.getMonth() + 1, 1);
  const range = new URLSearchParams({ from: month.toISOString(), until: next.toISOString() });
  return queryOptions({
    queryKey: ['events', month.toISOString()],
    queryFn: ({ signal }) => api<EventItem[]>('/events?' + range, { signal }),
  });
}

export function MeetingBanner() {
  const query = useQuery(nextMeeting);
  const meeting = query.data?.meeting;
  const [clock, setClock] = useState(() => performance.now());
  useEffect(() => {
    if (!meeting) return;
    const timer = setInterval(() => setClock(performance.now()), 5000);
    return () => clearInterval(timer);
  }, [meeting?.id]);
  const now = query.data ? Date.parse(query.data.server_now) + Math.max(0, clock - query.data.sampled) : 0;
  const minutes = meeting ? Math.max(0, Math.ceil((Date.parse(meeting.starts_at) - now) / 60_000)) : 0;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  return (
    <Link to="/plans" className="next-meeting row text-link">
      <span className="circle"><Icon name="calendar" /></span>
      <span className="grow">Следующая встреча
        {meeting && minutes > 0 ? <>
          <strong className="meeting-count block">{days > 0 && `${days} д `}{hours} ч {minutes % 60} мин</strong>
          <span className="sub block">{meeting.title} · {dateTime.format(new Date(meeting.starts_at))}</span>
        </> : <span className="sub block">{query.error ? 'Встреча недоступна' : query.isPending ? 'Загрузка…' : 'Дата пока не назначена'}</span>}
      </span>
      <Icon name="chevron" />
    </Link>
  );
}

function localInput(date: string | null | undefined, timeZone?: string) {
  if (!date) return '';
  const local = new Date(date);
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(local);
  return localDate(local, timeZone) + 'T' + time;
}

function eventInstant(wallTime: string, zone: string) {
  const nominal = Date.parse(wallTime + ':00Z');
  if (!Number.isFinite(nominal)) throw new Error('Проверьте дату и время события.');
  // Both offsets must be considered when clocks change around the selected date.
  const candidates = [-1, 0, 1].map(day => {
    const probe = nominal + day * 86_400_000;
    const local = localInput(new Date(probe).toISOString(), zone);
    return nominal - (Date.parse(local + ':00Z') - probe);
  }).filter(candidate => localInput(new Date(candidate).toISOString(), zone) === wallTime);
  if (!candidates.length) throw new Error('Этого времени нет в выбранном часовом поясе. Проверьте перевод часов.');
  return new Date(Math.min(...candidates)).toISOString();
}

export function Plans({ me }: { me: Me }) {
  const today = new Date();
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [eventEditor, setEventEditor] = useState<EventItem | null>();
  const [wishEditor, setWishEditor] = useState<Wish | null>();
  const month = new Date(today.getFullYear(), today.getMonth() + offset, 1);
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const offsetDays = (month.getDay() + 6) % 7;
  const events = useQuery(eventsQuery(month));
  const wishes = useQuery(wishesQuery);
  const completed = wishes.data?.filter(wish => wish.done_at).length ?? 0;
  const eventsByDate = useMemo(() => {
    const byDate = new Map<string, EventItem[]>();
    for (const event of events.data ?? []) {
      const date = calendarDate.format(new Date(event.starts_at));
      const existing = byDate.get(date);
      if (existing) existing.push(event);
      else byDate.set(date, [event]);
    }
    return byDate;
  }, [events.data]);
  const eventsShown = selected ? eventsByDate.get(selected) ?? [] : events.data;
  const client = useQueryClient();
  const toggle = useMutation({
    mutationFn: (wish: Wish) => api('/wishes/' + wish.id, {
      method: 'PATCH', csrf: me.csrf_token, body: { version: wish.version, done: !wish.done_at },
    }),
    onSettled: () => client.invalidateQueries({ queryKey: ['wishes'] }),
  });

  function monthStep(step: number) {
    setOffset(value => value + step);
    setSelected(null);
  }

  return (
    <>
      <Heading title="Впереди — мы.">Всё, что ждёт нас впереди.</Heading>
      <MeetingBanner />
      <h2 className="section-title">Календарь</h2>
      <section className="card">
        <div className="row calendar-header">
          <button type="button" className="icon-btn" aria-label="Предыдущий месяц" onClick={() => monthStep(-1)}>‹</button>
          <strong className="grow">{monthFormat.format(month)}</strong>
          <button type="button" className="icon-btn" aria-label="Следующий месяц" onClick={() => monthStep(1)}>›</button>
        </div>
        <div className="calendar-grid">
          {['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(day => <span className="sub" key={day}>{day}</span>)}
          {Array.from({ length: offsetDays }, (_, index) => <span key={'space' + index} />)}
          {Array.from({ length: days }, (_, index) => {
            const date = new Date(month.getFullYear(), month.getMonth(), index + 1);
            const key = calendarDate.format(date);
            const hasEvent = eventsByDate.has(key);
            return <button className="calendar-day" key={key} type="button" aria-pressed={selected === key}
              aria-label={calendarLabel.format(date) + (hasEvent ? ', есть планы' : '')}
              onClick={() => setSelected(value => value === key ? null : key)}>{index + 1}{hasEvent && <span />}</button>;
          })}
        </div>
      </section>
      <div className="row section-heading">
        <h2 className="section-title grow">События</h2>
        <button type="button" className="tiny" onClick={() => setEventEditor(null)}>Добавить событие</button>
      </div>
      {events.isPending && <Pending />}
      {events.error && <Failure error={events.error} retry={events.refetch} />}
      {eventsShown?.length === 0 && <p className="sub empty">Планов на этот период пока нет.</p>}
      {eventsShown?.map(event => (
        <button key={event.id} type="button" className="row listrow row-button" onClick={() => setEventEditor(event)}>
          <span className="circle"><Icon name="calendar" /></span>
          <span className="grow">
            <strong>{event.title}</strong>
            <span className="block sub">{dateTime.format(new Date(event.starts_at))}{event.place && ` · ${event.place}`}</span>
          </span>
          <Icon name="chevron" />
        </button>
      ))}
      <div className="row section-heading">
        <h2 className="section-title grow">Наши желания</h2>
        <button type="button" className="tiny" onClick={() => setWishEditor(null)}>Добавить желание</button>
      </div>
      {wishes.isPending && <Pending />}
      {wishes.error && <Failure error={wishes.error} retry={wishes.refetch} />}
      {toggle.error && <Failure error={toggle.error} />}
      {wishes.data?.length === 0 && <p className="sub empty">Запишите то, о чём мечтаете вместе.</p>}
      {!!wishes.data?.length && <section className="card">
        <label className="sub wishes-progress">Исполнено {completed} из {wishes.data.length}
          <progress value={completed} max={wishes.data.length} />
        </label>
        {wishes.data.map(wish => (
          <div className="row listrow" key={wish.id}>
            <input type="checkbox" checked={Boolean(wish.done_at)} aria-label={wish.title}
              disabled={toggle.isPending} onChange={() => toggle.mutate(wish)} />
            <div className="grow"><strong>{wish.title}</strong><span className="sub block">{wish.category}</span>
              {wish.done_at && <Link className="tiny" to="/history" state={{ title: wish.title }}>Записать в историю</Link>}
            </div>
            <button type="button" className="tiny" onClick={() => setWishEditor(wish)}>Изменить</button>
          </div>
        ))}
      </section>}
      {eventEditor !== undefined && <EventEditor me={me} event={eventEditor} selected={selected} close={() => setEventEditor(undefined)} />}
      {wishEditor !== undefined && <WishEditor me={me} wish={wishEditor} close={() => setWishEditor(undefined)} />}
    </>
  );
}

function EventEditor({ me, event, selected, close }: { me: Me; event: EventItem | null; selected: string | null; close: () => void }) {
  const client = useQueryClient();
  const requestKey = useRef(crypto.randomUUID());
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const initialZone = event?.timezone ?? browserZone;
  const zones = [...new Set([initialZone, browserZone, 'UTC', ...Intl.supportedValuesOf('timeZone')])];
  const save = useMutation({
    mutationFn: async (data: FormData | null) => {
      if (!data && event) return api('/events/' + event.id + '?version=' + event.version, { method: 'DELETE', csrf: me.csrf_token });
      if (!data) return;
      const starts = field(data, 'start');
      const ends = field(data, 'end');
      const zone = field(data, 'timezone');
      const unchanged = (value: string, previous: string | null | undefined) =>
        previous && zone === initialZone && localInput(previous, initialZone) === value ? previous : eventInstant(value, zone);
      return api('/events' + (event ? '/' + event.id : ''), {
        method: event ? 'PATCH' : 'POST',
        csrf: me.csrf_token,
        requestKey: requestKey.current,
        body: {
          title: field(data, 'title'), kind: field(data, 'kind'),
          starts_at: unchanged(starts, event?.starts_at), ends_at: ends ? unchanged(ends, event?.ends_at) : null,
          timezone: zone, place: field(data, 'place'),
          notes: field(data, 'notes'), version: event?.version,
        },
      });
    },
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['events'] }); void client.invalidateQueries(nextMeeting); close(); },
    onError: () => { void client.invalidateQueries({ queryKey: ['events'] }); },
  });
  return <Sheet title={event ? 'Событие' : 'Новое событие'} close={close}>
    <form className="form" onSubmit={submitForm(data => save.mutate(data))}>
      <label>Название<input name="title" defaultValue={event?.title} required maxLength={120} /></label>
      <label>Тип<select name="kind" defaultValue={event?.kind ?? 'meeting'}><option value="meeting">Встреча</option><option value="event">Событие</option></select></label>
      <label>Начало<input name="start" type="datetime-local" required defaultValue={event ? localInput(event.starts_at, initialZone) : selected ? selected + 'T18:00' : ''} /></label>
      <label>Окончание<input name="end" type="datetime-local" defaultValue={localInput(event?.ends_at, initialZone)} /></label>
      <label>Часовой пояс<select name="timezone" defaultValue={initialZone}>{zones.map(zone => <option key={zone}>{zone}</option>)}</select></label>
      <label>Место<input name="place" defaultValue={event?.place} maxLength={200} /></label>
      <label>Заметка<textarea name="notes" defaultValue={event?.notes} maxLength={2000} /></label>
      {save.error && <Failure error={save.error} />}
      <button className="primary" disabled={save.isPending}>Сохранить</button>
      {event && <button type="button" className="secondary" disabled={save.isPending}
        onClick={() => { if (confirm('Удалить событие?')) save.mutate(null); }}>Удалить событие</button>}
    </form>
  </Sheet>;
}

function WishEditor({ me, wish, close }: { me: Me; wish: Wish | null; close: () => void }) {
  const client = useQueryClient();
  const requestKey = useRef(crypto.randomUUID());
  const save = useMutation({
    mutationFn: async (data: FormData | null) => {
      if (!data && wish) return api('/wishes/' + wish.id + '?version=' + wish.version, { method: 'DELETE', csrf: me.csrf_token });
      if (!data) return;
      return api('/wishes' + (wish ? '/' + wish.id : ''), {
        method: wish ? 'PATCH' : 'POST', csrf: me.csrf_token, requestKey: requestKey.current,
        body: { title: field(data, 'title'), category: field(data, 'category'), version: wish?.version },
      });
    },
    onSuccess: () => { void client.invalidateQueries(wishesQuery); close(); },
    onError: () => { void client.invalidateQueries(wishesQuery); },
  });
  return <Sheet title={wish ? 'Желание' : 'Новое желание'} close={close}>
    <form className="form" onSubmit={submitForm(data => save.mutate(data))}>
      <label>О чём мечтаете<input name="title" defaultValue={wish?.title} maxLength={120} required /></label>
      <label>Категория<input name="category" defaultValue={wish?.category} maxLength={60} /></label>
      {save.error && <Failure error={save.error} />}
      <button className="primary" disabled={save.isPending}>Сохранить</button>
      {wish && <button type="button" className="secondary" disabled={save.isPending}
        onClick={() => { if (confirm('Удалить желание?')) save.mutate(null); }}>Удалить желание</button>}
    </form>
  </Sheet>;
}
