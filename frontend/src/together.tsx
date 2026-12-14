import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { api, ApiError, type Me } from './api';
import { Failure, Heading, Pending, Sheet, field, submitForm } from './components';
import { coupleQuery } from './data';
import { Icon } from './icons';
import { playSignalSound, prepareSignalSound, type Signal } from './signal-sound';
import { TouchCard } from './touch';

type Mood = { mine: boolean; mood: string; note: string; shared_at: string };
type SignalCooldowns = { hug: string | null; miss: string | null; server_now: string };
type SentSignal = { next_at: string; server_now: string };
type Question = { local_date: string; prompt: string; mine: string | null; other: string | null; locked: boolean };
type Ritual = { local_date: string; mine: string | null; mine_text: string | null; other_text: string | null; result: 'match' | 'different' | null };
type Letter = { id: string; mine: boolean; body: string | null; created_at: string; sent_at: string | null; opened_at: string | null };
const moods = { happy: 'Радостно', calm: 'Спокойно', miss: 'Скучаю', tired: 'Усталость', sad: 'Грустно', support: 'Нужна поддержка' };
const choices = { film: 'Посмотреть фильм', call: 'Созвониться', photo: 'Обменяться фото', talk: 'Просто поболтать' };
const shortTime = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });
const questionKey = ['question'];
const moodKey = ['moods'];
const letterKey = ['letters'];
const signalCooldownKey = ['signal-cooldowns'];
const signalTime = (next: string | null, now: string) => next ? Math.max(0, Date.parse(next) - Date.parse(now)) : 0;
const waitLabel = (seconds: number) => `Через ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

function refreshLetters(client: QueryClient) {
  void client.invalidateQueries({ queryKey: letterKey });
  void client.invalidateQueries({ queryKey: ['notifications'] });
}

export function SignalActions({ me, quick = false, compact = false }: { me: Me; quick?: boolean; compact?: boolean }) {
  const client = useQueryClient();
  const keys = useRef<Partial<Record<Signal, string>>>({});
  const [, updateClock] = useState(0);
  const cooldown = useQuery({
    queryKey: signalCooldownKey,
    queryFn: async ({ signal }) => {
      const { hug, miss, server_now } = await api<SignalCooldowns>('/signals/cooldowns', { signal });
      const now = performance.now();
      return { hug: now + signalTime(hug, server_now), miss: now + signalTime(miss, server_now) };
    },
  });
  const now = performance.now();
  const wait = {
    hug: Math.ceil(Math.max(0, (cooldown.data?.hug ?? 0) - now) / 1000),
    miss: Math.ceil(Math.max(0, (cooldown.data?.miss ?? 0) - now) / 1000),
  };
  const waiting = Boolean(wait.hug || wait.miss);
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => updateClock(value => value + 1), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  async function rememberCooldown(kind: Signal, duration: number) {
    const until = performance.now() + duration;
    await client.cancelQueries({ queryKey: signalCooldownKey });
    client.setQueryData(signalCooldownKey, (previous: Record<Signal, number> | undefined) => ({
      hug: 0, miss: 0, ...previous, [kind]: until,
    }));
  }
  const [sent, setSent] = useState<{ kind: Signal; token: number }>();
  useEffect(() => {
    if (!sent) return;
    const timer = setTimeout(() => setSent(undefined), 3200);
    return () => clearTimeout(timer);
  }, [sent]);
  const [quickAction, setQuickAction] = useState<'letter' | 'mood'>();
  const closeQuickAction = () => setQuickAction(undefined);
  const send = useMutation({
    mutationFn: (kind: Signal) => api<SentSignal>('/signals', {
      method: 'POST', csrf: me.csrf_token, body: { kind }, requestKey: (keys.current[kind] ??= crypto.randomUUID()),
    }),
    onSuccess: (result, kind) => {
      delete keys.current[kind];
      void rememberCooldown(kind, signalTime(result.next_at, result.server_now));
      setSent({ kind, token: performance.now() });
      navigator.vibrate?.(24);
      playSignalSound(kind);
      void client.invalidateQueries({ queryKey: ['notifications'] });
    },
    onError: (error, kind) => {
      if (error instanceof ApiError && error.status === 429 && error.retryAfter) {
        delete keys.current[kind];
        void rememberCooldown(kind, error.retryAfter * 1000);
      }
    },
  });
  function sendSignal(kind: Signal) {
    prepareSignalSound();
    send.mutate(kind);
  }
  return <section className={compact ? 'hero-signal' : 'signal-actions'}>
    {compact ? <button type="button" className="icon-btn" aria-label={wait.hug ? 'Обнять партнёра. ' + waitLabel(wait.hug) : 'Обнять партнёра'}
      title={wait.hug ? waitLabel(wait.hug) : undefined}
      disabled={send.isPending || !!wait.hug} onClick={() => sendSignal('hug')}><Icon name="heart" /></button> : <div className="tiles">
      <button type="button" className="tile" disabled={send.isPending || !!wait.hug} onClick={() => sendSignal('hug')}>
        <Icon name="heart" /><strong>Обнять</strong><span>{wait.hug ? waitLabel(wait.hug) : 'Чуть теплее на расстоянии'}</span>
      </button>
      <button type="button" className="tile" disabled={send.isPending || !!wait.miss} onClick={() => sendSignal('miss')}>
        <Icon name="moon" /><strong>Скучаю</strong><span>{wait.miss ? waitLabel(wait.miss) : 'Дать знать, что думаешь'}</span>
      </button>
      {quick && <>
        <button className="tile" type="button" onClick={() => setQuickAction('letter')}><Icon name="letter" /><strong>Послание</strong></button>
        <button className="tile" type="button" onClick={() => setQuickAction('mood')}><Icon name="smile" /><strong>Настроение</strong></button>
      </>}
    </div>}
    {quickAction === 'letter' && <LetterEditor me={me} close={closeQuickAction} />}
    {quickAction === 'mood' && <MoodEditor me={me} close={closeQuickAction} />}
    {sent && createPortal(<div className="signal-feedback" data-signal={sent.kind} role="status">
      <div className="signal-emblem" aria-hidden="true"><Icon name={sent.kind === 'hug' ? 'heart' : 'moon'} /></div>
      <strong>{sent.kind === 'hug' ? 'Объятие отправлено' : 'Сигнал «Скучаю» отправлен'}</strong>
    </div>, document.body, sent.token)}
    {send.error && !(send.error instanceof ApiError && send.error.retryAfter)
      && (compact ? <span className="sub hero-signal-error" role="status">Не отправлено</span> : <Failure error={send.error} />)}
  </section>;
}

export function QuestionCard({ me }: { me: Me }) {
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const question = useQuery({
    queryKey: questionKey, queryFn: ({ signal }) => api<Question>('/questions/today', { signal }), refetchInterval: 60_000,
  });
  const result = question.data;
  const save = useMutation({
    mutationFn: (body: string | null) => api('/questions/today/answer', {
      method: body === null ? 'DELETE' : 'PUT', csrf: me.csrf_token,
      body: { body, local_date: result?.local_date },
    }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: questionKey }); setEditing(false); },
    onError: () => { void client.invalidateQueries({ queryKey: questionKey }); },
  });
  return <section className="qcard" id="question">
    <div className="eyebrow">Вопрос дня</div>
    {question.isPending && <Pending />}
    {question.error && <Failure error={question.error} retry={question.refetch} />}
    {result && <>
      <h3>{result.prompt}</h3>
      {result.mine && <div className="answer"><small>Твой ответ</small><p>{result.mine}</p></div>}
      {result.other && <div className="answer"><small>Ответ партнёра</small><p>{result.other}</p></div>}
      {result.mine && !result.locked && <p className="sub">Ответы откроются, когда вы ответите вдвоём.</p>}
      {!result.locked && <button type="button" className="secondary" onClick={() => setEditing(true)}>
        {result.mine ? 'Изменить ответ' : 'Ответить на вопрос'}
      </button>}
      {result.mine && <button className="tiny" type="button" disabled={save.isPending}
        onClick={() => { if (confirm('Удалить свой ответ?')) save.mutate(null); }}>Удалить ответ</button>}
    </>}
    {save.error && !editing && <Failure error={save.error} />}
    {editing && result && <Sheet title="Твой ответ" close={() => setEditing(false)}>
      <form className="form" onSubmit={submitForm(data => save.mutate(field(data, 'body')))}>
        <p>{result.prompt}</p>
        <label>Ответ<textarea name="body" defaultValue={result.mine ?? ''} maxLength={2000} required /></label>
        {save.error && <Failure error={save.error} />}
        <button className="primary" disabled={save.isPending}>Сохранить ответ</button>
      </form>
    </Sheet>}
  </section>;
}

function useMoods() {
  return useQuery({ queryKey: moodKey, queryFn: ({ signal }) => api<Mood[]>('/moods/current', { signal }), refetchInterval: 60_000 });
}

function MoodEditor({ me, close }: { me: Me; close: () => void }) {
  const client = useQueryClient();
  const query = useMoods();
  const mine = query.data?.find(mood => mood.mine);
  const save = useMutation({
    mutationFn: (data: FormData | null) => api('/moods/current', {
      method: data ? 'PUT' : 'DELETE', csrf: me.csrf_token,
      body: data ? { mood: field(data, 'mood'), note: field(data, 'note') } : undefined,
    }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: moodKey }); close(); },
  });
  return <Sheet title="Как ты сейчас?" close={close}>
    {query.isPending && <Pending />}
    {query.error && <Failure error={query.error} retry={query.refetch} />}
    {query.data && <form className="form" onSubmit={submitForm(data => save.mutate(data))}>
      <label>Настроение<select name="mood" defaultValue={mine?.mood}>
        {Object.entries(moods).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
      </select></label>
      <label>Заметка<textarea name="note" maxLength={400} defaultValue={mine?.note} /></label>
      <p className="sub">Партнёр увидит это настроение в течение 24 часов.</p>
      {save.error && <Failure error={save.error} />}
      <button className="primary" disabled={save.isPending}>Поделиться</button>
      {mine && <button className="secondary" type="button" disabled={save.isPending} onClick={() => save.mutate(null)}>Убрать настроение</button>}
    </form>}
  </Sheet>;
}

function MoodCard({ me }: { me: Me }) {
  const [editing, setEditing] = useState(false);
  const query = useMoods();
  const mine = query.data?.find(mood => mood.mine);
  return <section className="card" id="mood">
    <div className="row"><Icon name="smile" /><h3>Настроение</h3></div>
    {query.isPending && <Pending />}
    {query.error && <Failure error={query.error} retry={query.refetch} />}
    {query.data?.map(mood => <div className="answer" key={String(mood.mine)}>
      <div className="row mood-stamp">
        <small>{mood.mine ? 'У тебя' : 'У партнёра'}</small>
        <time className="sub" dateTime={mood.shared_at}>{shortTime.format(new Date(mood.shared_at))}</time>
      </div>
      <p>{moods[mood.mood as keyof typeof moods]}</p>
      {mood.note && <p className="sub">{mood.note}</p>}
    </div>)}
    <button className="secondary" type="button" onClick={() => setEditing(true)}>{mine ? 'Изменить настроение' : 'Поделиться настроением'}</button>
    {editing && <MoodEditor me={me} close={() => setEditing(false)} />}
  </section>;
}

function RitualCard({ me }: { me: Me }) {
  const client = useQueryClient();
  const queryKey = ['ritual'];
  const query = useQuery({
    queryKey, queryFn: ({ signal }) => api<Ritual>('/rituals/today', { signal }), refetchInterval: 60_000,
  });
  const save = useMutation({
    mutationFn: (choice: { choice: string; custom_text?: string } | null) => api('/rituals/today/choice', {
      method: choice ? 'PUT' : 'DELETE', csrf: me.csrf_token, body: { ...choice, local_date: query.data?.local_date },
    }),
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  const ritual = query.data;
  return <section className="card ritual" id="ritual">
    <div className="eyebrow">Маленький ритуал дня</div><h3>Чего хочется сегодня?</h3>
    {query.isPending && <Pending />}
    {query.error && <Failure error={query.error} retry={query.refetch} />}
    {ritual && <>
      <div className="ritual-options">{Object.entries(choices).map(([id, label]) =>
        <button className="secondary" type="button" key={id} aria-pressed={ritual.mine === id}
          disabled={!!ritual.result || save.isPending} onClick={() => save.mutate({ choice: id })}>{label}</button>)}</div>
      {!ritual.result && <form className="form ritual-custom" key={ritual.mine_text ?? ''} onSubmit={submitForm(data =>
        save.mutate({ choice: 'custom', custom_text: field(data, 'custom').trim() }))}>
        <label>Своё пожелание<input name="custom" defaultValue={ritual.mine_text ?? ''} maxLength={150} required /></label>
        <button className="secondary" disabled={save.isPending}>Предложить</button>
      </form>}
      {ritual.result && ritual.mine_text && <div className="answer"><small>Твоё пожелание</small><p>{ritual.mine_text}</p></div>}
      {ritual.other_text && <div className="answer"><small>Пожелание партнёра</small><p>{ritual.other_text}</p></div>}
      {ritual.result ? <p role="status">{ritual.result === 'match' ? 'Вы выбрали одно и то же.' : 'Сегодня вы выбрали разное.'}</p>
        : ritual.mine ? <><p className="sub">Ждём, когда партнёр выберет.</p>
          <button type="button" className="tiny" disabled={save.isPending} onClick={() => save.mutate(null)}>Убрать выбор</button></>
          : <p className="sub">Результат откроется после двух выборов.</p>}
    </>}
    {save.error && <Failure error={save.error} />}
  </section>;
}

function Letters({ me }: { me: Me }) {
  const client = useQueryClient();
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  const linked = params.get('letter');
  const [selected, setSelected] = useState<string | null | undefined>();
  const [editing, setEditing] = useState(params.get('compose') === '1');
  const [revealing, setRevealing] = useState<string>();
  const active = selected === undefined ? linked : selected;
  const close = () => { setSelected(null); setEditing(false); setRevealing(undefined); };
  useEffect(() => {
    if (!revealing) return;
    const timer = setTimeout(() => setRevealing(undefined), 1150);
    return () => clearTimeout(timer);
  }, [revealing]);
  const query = useQuery({ queryKey: letterKey, queryFn: ({ signal }) => api<Letter[]>('/letters', { signal }) });
  const detail = useQuery({
    queryKey: [...letterKey, active], queryFn: ({ signal }) => api<Letter>('/letters/' + encodeURIComponent(active!), { signal }),
    enabled: Boolean(active),
  });
  const open = useMutation({
    mutationFn: (id: string) => api<Letter>('/letters/' + id + '/open', { method: 'POST', csrf: me.csrf_token }),
    onSuccess: letter => {
      if (!matchMedia('(prefers-reduced-motion: reduce)').matches) setRevealing(letter.id);
      client.setQueryData([...letterKey, letter.id], letter);
      refreshLetters(client);
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api('/letters/' + id, { method: 'DELETE', csrf: me.csrf_token }),
    onSuccess: () => { refreshLetters(client); close(); },
  });
  return <section className="card letters" id="letters">
    <div className="row"><Icon name="letter" /><h3 className="grow">Послания</h3>
      <button type="button" className="tiny" onClick={() => { setSelected(null); setEditing(true); }}>Написать</button>
    </div>
    {query.isPending && <Pending />}
    {query.error && <Failure error={query.error} retry={query.refetch} />}
    {query.data?.length === 0 && <p className="sub">Здесь будут ваши письма.</p>}
    {query.data?.map(letter => <button type="button" className="letter-row row" key={letter.id}
      onClick={() => { setSelected(letter.id); setEditing(letter.mine && !letter.sent_at); }}>
      <Icon name="letter" />
      <span className="grow">
        <strong>{!letter.sent_at ? 'Черновик' : letter.mine ? 'Твоё послание' : letter.opened_at ? 'Послание от партнёра' : 'Запечатанное послание'}</strong>
        <span className="sub block">{shortTime.format(new Date(letter.sent_at ?? letter.created_at))}</span>
      </span><Icon name="chevron" />
    </button>)}
    {editing ? <LetterEditor me={me} draft={detail.data ?? query.data?.find(letter => letter.id === active)} close={close} />
      : active && <Sheet title="Послание" close={close}>
        {detail.isPending && <Pending />}
        {detail.error && <Failure error={detail.error} retry={detail.refetch} />}
        {detail.data && (detail.data.body === null || revealing === active ?
          <div className="sealed-letter">
            <div className="letter-envelope" data-opening={revealing === active} aria-hidden="true">
              <span className="envelope-paper"><Icon name="heart" /></span>
              <span className="envelope-pocket" />
              <span className="envelope-flap" />
              <span className="envelope-seal"><Icon name="heart" /></span>
              <span className="envelope-spark spark-left"><Icon name="spark" /></span>
              <span className="envelope-spark spark-right"><Icon name="spark" /></span>
            </div>
            <button type="button" className="primary" disabled={open.isPending || revealing === active}
              data-opening={revealing === active} onClick={() => open.mutate(active)}>Открыть послание</button>
          </div> : <p className="letter-body">{detail.data.body}</p>)}
        {open.error && <Failure error={open.error} />}
        {remove.error && <Failure error={remove.error} />}
        {detail.data?.mine && <button type="button" className="tiny" disabled={remove.isPending}
          onClick={() => { if (confirm('Удалить своё послание?')) remove.mutate(active); }}>Удалить послание</button>}
      </Sheet>}
  </section>;
}

function LetterEditor({ me, draft, close }: { me: Me; draft?: Letter; close: () => void }) {
  const client = useQueryClient();
  const key = useRef(crypto.randomUUID());
  const done = () => { refreshLetters(client); close(); };
  const save = useMutation({
    mutationFn: async ({ body, send }: { body: string; send: boolean }) => {
      const row = await api<Letter>(draft ? '/letters/' + draft.id : '/letters', {
        method: draft ? 'PATCH' : 'POST', csrf: me.csrf_token, requestKey: key.current, body: { body, draft: !send },
      });
      if (draft && send) await api('/letters/' + row.id + '/send', { method: 'POST', csrf: me.csrf_token });
    },
    onSuccess: done,
  });
  const erase = useMutation({
    mutationFn: () => api('/letters/' + draft?.id, { method: 'DELETE', csrf: me.csrf_token }),
    onSuccess: done,
  });
  return <Sheet title={draft ? 'Черновик' : 'Новое послание'} close={close}>
    <form className="form" onSubmit={event => {
      event.preventDefault();
      const submitter = (event.nativeEvent as SubmitEvent).submitter;
      save.mutate({ body: field(new FormData(event.currentTarget), 'body'), send: submitter?.getAttribute('value') === 'send' });
    }}>
      <label>Твоё письмо<textarea name="body" required maxLength={4000} defaultValue={draft?.body ?? ''} /></label>
      {save.error && <Failure error={save.error} />}
      {erase.error && <Failure error={erase.error} />}
      <button className="primary" disabled={save.isPending} value="send">Запечатать и отправить</button>
      <button className="secondary" disabled={save.isPending} value="draft">Сохранить черновик</button>
      {draft && <button type="button" className="tiny" disabled={erase.isPending}
        onClick={() => { if (confirm('Удалить черновик?')) erase.mutate(); }}>Удалить черновик</button>}
    </form>
  </Sheet>;
}

export function Together({ me }: { me: Me }) {
  const couple = useQuery(coupleQuery);
  return <>
    <Heading title="Ближе.">Даже когда мы далеко друг от друга.</Heading>
    {couple.isPending && <Pending />}
    {couple.error && <Failure error={couple.error} retry={couple.refetch} />}
    {couple.data && !couple.data.partner_name && <Link className="primary" to="/setup">Пригласить партнёра</Link>}
    {couple.data?.partner_name && <>
      <TouchCard me={me} />
      <RitualCard me={me} />
      <QuestionCard me={me} />
      <Letters me={me} />
      <SignalActions me={me} />
      <MoodCard me={me} />
    </>}
  </>;
}
