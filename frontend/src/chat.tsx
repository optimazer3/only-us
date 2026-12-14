import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { infiniteQueryOptions, useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, type Me } from './api';
import { Failure, Pending, Sheet, photoUrl } from './components';
import { coupleQuery } from './data';
import { uploadPhoto } from './history';
import { Icon } from './icons';
import { PhotoViewer } from './photo-viewer';

type Message = {
  id: string;
  mine: boolean;
  body: string;
  media_id: string | null;
  media_kind: 'photo' | 'mp4' | 'mov' | 'webm' | null;
  created_at: string;
  reply: Quote | null;
  my_reaction: Reaction | null;
  partner_reaction: Reaction | null;
};

type Quote = Pick<Message, 'id' | 'mine' | 'body' | 'media_kind'>;
const reactions = {
  heart: ['❤️', 'Сердце'], love: ['🥰', 'Влюблённость'], hands: ['🫶', 'Руки-сердечко'],
  touched: ['🥹', 'До слёз'], sparkle: ['✨', 'Искры'],
} as const;
type Reaction = keyof typeof reactions;
const quoteText = (quote: Quote) => quote.body || (quote.media_kind === 'photo' ? 'Фото' : 'Видео');

type Attachment = { file: File; video: boolean };
type Outgoing = { key: string; body: string; attachment?: Attachment; media?: string; reply?: string };
const photoAccept = 'image/jpeg,image/png,image/webp,.jpeg,.jpg,.png,.webp';
const videoAccept = 'video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm';
const time = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit' });
const date = new Intl.DateTimeFormat('ru', { dateStyle: 'medium' });

export const chatQuery = (session: string) => infiniteQueryOptions({
  queryKey: ['chat-messages', session],
  initialPageParam: '' as string,
  queryFn: ({ pageParam, signal }) =>
    api<Message[]>('/chat/messages' + (pageParam ? '?before=' + pageParam : ''), { signal }),
  getNextPageParam: latest => latest.length === 30 ? latest.at(-1)?.id : undefined,
});

export function Chat({ me }: { me: Me }) {
  const couple = useQuery(coupleQuery);
  const partner = couple.data?.partner_name;
  const query = chatQuery(me.csrf_token);
  const messages = useInfiniteQuery({ ...query, enabled: Boolean(partner) });
  const client = useQueryClient();
  const panel = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const pinned = useRef(true);
  const anchor = useRef<{ id: string; offset: number } | undefined>(undefined);
  const last = useRef<string | undefined>(undefined);
  const pending = useRef<Outgoing | undefined>(undefined);
  const swipe = useRef<{ pointer: number; x: number; y: number; distance: number } | undefined>(undefined);
  const swipedAt = useRef(0);
  const [reply, setReply] = useState<Quote>();
  const [menu, setMenu] = useState<string>();
  const [unread, setUnread] = useState(false);
  const [body, setBody] = useState('');
  const [attachment, setAttachment] = useState<Attachment>();
  const [opened, setOpened] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const entries = messages.data?.pages.flat().reverse() ?? [];
  const latest = entries.at(-1)?.id;
  const selected = entries.find(message => message.id === menu);
  const react = useMutation({
    mutationFn: ({ message, reaction }: { message: string; reaction: Reaction | null }) =>
      api(`/chat/messages/${message}/reaction`, { method: 'PUT', csrf: me.csrf_token, body: { reaction } }),
    onSuccess: () => { setMenu(undefined); return client.invalidateQueries({ queryKey: query.queryKey }); },
  });

  const send = useMutation({
    mutationFn: async (draft: Outgoing) => {
      if (draft.attachment && !draft.media) {
        const { video, file } = draft.attachment;
        if (video) {
          const form = new FormData();
          form.append('video', file);
          draft.media = (await api<{ id: string }>('/chat/videos', { method: 'POST', csrf: me.csrf_token, body: form })).id;
        } else {
          draft.media = (await uploadPhoto(file, me.csrf_token, true)).id;
        }
      }
      return api<Message>('/chat/messages', {
        method: 'POST', csrf: me.csrf_token, requestKey: draft.key,
        body: { body: draft.body, media_id: draft.media, reply_id: draft.reply },
      });
    },
    onSuccess: async message => {
      pending.current = undefined;
      pinned.current = true;
      setUnread(false);
      setBody('');
      setAttachment(undefined);
      setReply(undefined);
      await client.cancelQueries({ queryKey: query.queryKey });
      client.setQueryData<InfiniteData<Message[], string>>(query.queryKey, current => {
        if (!current) return { pages: [[message]], pageParams: [''] };
        if (current.pages.some(page => page.some(entry => entry.id === message.id))) return current;
        return { ...current, pages: [[message, ...(current.pages[0] ?? [])], ...current.pages.slice(1)] };
      });
      void client.invalidateQueries({ queryKey: query.queryKey });
    },
  });

  useLayoutEffect(() => {
    const list = scroll.current;
    if (!list) return;
    if (pinned.current) list.scrollTop = list.scrollHeight;
    else if (anchor.current) {
      const { id, offset } = anchor.current;
      const previous = list.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
      if (previous) list.scrollTop += previous.getBoundingClientRect().top - list.getBoundingClientRect().top - offset;
    }
    if (!pinned.current && last.current && latest && latest !== last.current) setUnread(true);
    last.current = latest;
    anchor.current = undefined;
  }, [messages.data, latest, partner]);

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const layout = panel.current?.closest<HTMLElement>('.tab-layout');
    if (!viewport || !layout) return;
    const resize = () => {
      if (viewport.scale === 1 && viewport.height < window.innerHeight - 80) {
        layout.dataset.chatKeyboard = '';
        layout.style.setProperty('--chat-viewport', `${viewport.height}px`);
        layout.style.setProperty('--chat-viewport-top', `${viewport.offsetTop}px`);
      } else {
        delete layout.dataset.chatKeyboard;
        layout.style.removeProperty('--chat-viewport');
        layout.style.removeProperty('--chat-viewport-top');
      }
      if (pinned.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    };
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    resize();
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
      delete layout.dataset.chatKeyboard;
      layout.style.removeProperty('--chat-viewport');
      layout.style.removeProperty('--chat-viewport-top');
    };
  }, []);

  function onScroll() {
    const list = scroll.current!;
    pinned.current = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    if (pinned.current && unread) setUnread(false);
  }

  function older() {
    const list = scroll.current!;
    const top = list.getBoundingClientRect().top;
    const first = Array.from(list.querySelectorAll<HTMLElement>('[data-message-id]'))
      .find(entry => entry.getBoundingClientRect().bottom > top);
    if (first?.dataset.messageId) anchor.current = { id: first.dataset.messageId, offset: first.getBoundingClientRect().top - top };
    void messages.fetchNextPage().then(result => {
      if (result.isFetchNextPageError) anchor.current = undefined;
    });
  }

  function choose(file?: File) {
    if (!file) return;
    const video = /\.(mp4|mov|webm)$/i.test(file.name) || /^(video\/(mp4|quicktime|webm))$/.test(file.type);
    const photo = /\.(jpe?g|png|webp)$/i.test(file.name) || /^(image\/(jpeg|png|webp))$/.test(file.type);
    send.reset();
    if (!video && !photo) {
      setNotice('Выберите фото JPEG, PNG, WebP или видео MP4, MOV, WebM.');
      return;
    }
    const limit = video ? 64 : 15;
    if (file.size === 0 || file.size > limit * 1024 * 1024) {
      setNotice(video ? 'Выберите видео размером до 64 МБ.' : 'Выберите фото размером до 15 МБ.');
      return;
    }
    setNotice(undefined);
    setAttachment({ file, video });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = body.trim();
    if (send.isPending || (!message && !attachment)) return;
    setNotice(undefined);
    let draft = pending.current;
    if (!draft || draft.body !== message || draft.attachment !== attachment || draft.reply !== reply?.id) {
      draft = { key: crypto.randomUUID(), body: message, attachment, reply: reply?.id };
      pending.current = draft;
    }
    send.mutate(draft);
  }

  function answer(message: Message) {
    if (send.isPending) return;
    setReply(message);
    composer.current?.focus({ preventScroll: true });
  }

  return <section className="chat-panel" ref={panel} aria-labelledby="chat-title">
    <header className="chat-heading">
      <h1 id="chat-title">Чат</h1>
      {partner && <p>{partner}</p>}
    </header>
    {!couple.data && (couple.error ? <Failure error={couple.error} retry={couple.refetch} /> : <Pending />)}
    {couple.data && !partner && <div className="empty">
      <p>Подключите партнёра, чтобы начать переписку.</p>
      <Link to="/setup" className="tiny">Пригласить партнёра</Link>
    </div>}
    {partner && <>
      <div className="chat-thread">
        <div className="chat-messages" ref={scroll} onScroll={onScroll} role="region" aria-label="Переписка" tabIndex={0}>
          {messages.isPending && <Pending />}
          {messages.error && !messages.data && <Failure error={messages.error} retry={messages.refetch} />}
          {messages.data && entries.length === 0 && <p className="chat-empty">Отправьте первое сообщение.</p>}
          {messages.hasNextPage && <button className="chat-older tiny" type="button" disabled={messages.isFetching} onClick={older}>
            {messages.isFetchingNextPage ? 'Загрузка…' : messages.isFetchNextPageError ? 'Повторить загрузку' : 'Предыдущие сообщения'}
          </button>}
          <div className="chat-transcript" role="log" aria-label="Сообщения" aria-relevant="additions">
            {entries.map((message, index) => {
              const label = date.format(new Date(message.created_at));
              const previous = entries[index - 1];
              return <div key={message.id}>
                {(!previous || date.format(new Date(previous.created_at)) !== label) && <p className="chat-date">{label}</p>}
                <article className={message.mine ? 'chat-bubble mine' : 'chat-bubble'} data-message-id={message.id}
                  data-latest={message.id === latest ? '' : undefined}
                  onPointerDown={event => {
                    if (message.mine || event.pointerType !== 'touch' || !event.isPrimary ||
                      (event.target as Element).closest('footer, video')) return;
                    swipe.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, distance: 0 };
                  }}
                  onPointerMove={event => {
                    const start = swipe.current;
                    if (!start || start.pointer !== event.pointerId) return;
                    const dx = event.clientX - start.x;
                    if (!start.distance && Math.abs(event.clientY - start.y) > Math.max(10, dx)) {
                      swipe.current = undefined;
                      return;
                    }
                    start.distance = Math.max(0, dx);
                    event.currentTarget.style.setProperty('--reply-drag', `${Math.min(start.distance, 70)}px`);
                  }}
                  onPointerUp={event => {
                    const start = swipe.current;
                    swipe.current = undefined;
                    event.currentTarget.style.removeProperty('--reply-drag');
                    if (start?.pointer === event.pointerId && start.distance >= 52) {
                      swipedAt.current = performance.now() + 400;
                      answer(message);
                    }
                  }}
                  onClickCapture={event => {
                    if (event.detail > 0 && swipedAt.current > performance.now()) {
                      event.preventDefault();
                      event.stopPropagation();
                    }
                  }}
                  onPointerCancel={event => {
                    swipe.current = undefined;
                    event.currentTarget.style.removeProperty('--reply-drag');
                  }}
                  aria-label={message.mine ? 'Ваше сообщение' : `Сообщение от ${partner}`}>
                  {message.reply && <div className="chat-quote">
                    <strong>{message.reply.mine ? 'Вы' : partner}</strong><span>{quoteText(message.reply)}</span>
                  </div>}
                  {message.media_id && (message.media_kind === 'photo' ?
                    <button className="chat-photo" type="button" onClick={() => setOpened(message.media_id!)} aria-label="Открыть фото">
                      <img src={photoUrl(message.media_id, 'card')} alt="" loading="lazy" decoding="async" />
                    </button> :
                    <video controls playsInline preload="none" aria-label="Видео в чате" src={'/api/v1/chat/videos/' + message.media_id} />)}
                  {message.body && <p className="chat-text">{message.body}</p>}
                  <footer className="chat-bubble-footer">
                    {message.media_id && message.media_kind !== 'photo' &&
                      <a href={'/api/v1/chat/videos/' + message.media_id} download={`only-us.${message.media_kind}`}>Скачать видео</a>}
                    {!message.mine && <button className="chat-message-action" type="button" aria-label="Ответить"
                      onClick={() => answer(message)}><Icon name="reply" /></button>}
                    <button className="chat-message-action" type="button" aria-label="Выбрать реакцию"
                      onClick={() => { react.reset(); setMenu(message.id); }}>
                      {message.my_reaction || message.partner_reaction ? <>
                        {message.my_reaction && <span>{reactions[message.my_reaction][0]}</span>}
                        {message.partner_reaction && <span>{reactions[message.partner_reaction][0]}</span>}
                      </> : <Icon name="smile" />}
                    </button>
                    <time dateTime={message.created_at}>{time.format(new Date(message.created_at))}</time>
                  </footer>
                </article>
              </div>;
            })}
          </div>
        </div>
        {unread && <button className="chat-new" type="button" onClick={() => {
          pinned.current = true;
          if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
          setUnread(false);
        }}>К новым сообщениям</button>}
      </div>
      <form className="chat-composer" onSubmit={submit}>
        {reply && <div className="chat-file chat-reply-draft">
          <div className="chat-quote"><strong>{partner}</strong><span>{quoteText(reply)}</span></div>
          <button type="button" className="chat-action" disabled={send.isPending} aria-label="Отменить ответ"
            onClick={() => setReply(undefined)}><Icon name="close" /></button>
        </div>}
        {attachment && <div className="chat-file">
          <Icon name={attachment.video ? 'attach' : 'photo'} />
          <span>{attachment.file.name}</span>
          <button type="button" className="chat-action" disabled={send.isPending} aria-label="Убрать вложение"
            onClick={() => { setAttachment(undefined); send.reset(); }}><Icon name="close" /></button>
        </div>}
        {(notice || send.error) && <p className="chat-error" role="alert">{notice ?? send.error?.message}</p>}
        {send.isPending && <p className="chat-status" role="status">{attachment ? 'Отправляем вложение…' : 'Отправляем…'}</p>}
        <div className="chat-compose-row">
          <input ref={input} hidden type="file" accept={photoAccept + ',' + videoAccept} aria-label="Выбрать фото или видео"
            onChange={event => {
              choose(event.currentTarget.files?.[0]);
              event.currentTarget.value = '';
            }} />
          <button className="chat-action" type="button" aria-label="Прикрепить фото или видео" disabled={send.isPending}
            onClick={() => input.current?.click()}><Icon name="attach" /></button>
          <textarea ref={composer} rows={1} aria-label="Сообщение" placeholder="Сообщение" maxLength={4000}
            readOnly={send.isPending} value={body} onChange={event => setBody(event.target.value)} />
          <button className="chat-action chat-send" type="submit" aria-label="Отправить сообщение"
            disabled={send.isPending || (!body.trim() && !attachment)}
            onMouseDown={event => { if (document.activeElement === composer.current) event.preventDefault(); }}
            onTouchEnd={event => {
              const touch = event.changedTouches[0];
              if (!touch || event.touches.length || document.activeElement !== composer.current) return;
              const button = event.currentTarget;
              const bounds = button.getBoundingClientRect();
              if (touch.clientX < bounds.left || touch.clientX > bounds.right ||
                touch.clientY < bounds.top || touch.clientY > bounds.bottom) return;
              if (!event.cancelable) return;
              event.preventDefault();
              button.form?.requestSubmit(button);
            }}>
            <Icon name="send" />
          </button>
        </div>
      </form>
    </>}
    {opened && <Sheet title="Фото из чата" close={() => setOpened(undefined)} fullscreen>
      <PhotoViewer src={photoUrl(opened, 'original')} previewSrc={photoUrl(opened, 'card')} alt="Фото из чата" />
    </Sheet>}
    {selected && <Sheet title="Реакция на сообщение" close={() => setMenu(undefined)}>
      <div className="chat-reaction-picker">
        {Object.entries(reactions).map(([name, [emoji, label]]) => {
          const reaction = name as Reaction;
          const pressed = selected.my_reaction === reaction;
          return <button key={reaction} type="button" aria-label={label} aria-pressed={pressed} disabled={react.isPending}
            onClick={() => react.mutate({ message: selected.id, reaction: pressed ? null : reaction })}>{emoji}</button>;
        })}
      </div>
      {react.error && <Failure error={react.error} />}
    </Sheet>}
  </section>;
}
