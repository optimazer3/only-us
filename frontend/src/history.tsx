import { useEffect, useId, useRef, useState, type ChangeEvent } from 'react';
import { infiniteQueryOptions, useInfiniteQuery, useMutation, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { api, type Me } from './api';
import { Failure, Pending, Sheet, field, localDate, photoUrl, submitForm } from './components';
import { Icon } from './icons';
import { PhotoViewer } from './photo-viewer';

type Memory = {
  id: string;
  title: string;
  body: string;
  event_date: string;
  version: number;
  owned: boolean;
  photos: string[];
  reactions: Reactions;
};

const reactionChoices = [
  { id: 'heart', emoji: '❤️', label: 'Сердце' },
  { id: 'love', emoji: '🥰', label: 'Влюблённость' },
  { id: 'hands', emoji: '🫶', label: 'С любовью' },
  { id: 'touched', emoji: '🥹', label: 'Трогательно' },
  { id: 'sparkle', emoji: '✨', label: 'Искры' },
] as const;
type Reaction = typeof reactionChoices[number]['id'];
type Reactions = { mine: Reaction | null; partner: Reaction | null };

interface ImageChoice { preview: string; id?: string; file?: File }
const dateFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeZone: 'UTC' });
const commentTime = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });
type Comment = { id: string; author_name: string; mine: boolean; body: string; created_at: string };
const MAX_PHOTOS = 6;

export const memoriesQuery = infiniteQueryOptions({
  queryKey: ['memories'],
  queryFn: ({ pageParam, signal }) => api<Memory[]>('/memories' + (pageParam ? '?before=' + pageParam : ''), { signal }),
  initialPageParam: '',
  getNextPageParam: page => page.length === 20 ? page.at(-1)?.id : undefined,
});

export function LatestMemory() {
  const query = useQuery({ queryKey: ['memories', 'latest'], queryFn: ({ signal }) => api<Memory[]>('/memories?limit=1', { signal }) });
  const item = query.data?.[0];
  return item && <section>
    <h2 className="section-title">Последний момент</h2>
    <Link className="card memory-card text-link" to="/history">
      {item.photos[0] && <span className="memory-cover"><img src={photoUrl(item.photos[0], 'card')} alt="" loading="lazy" decoding="async" /></span>}
      <div className="memory-copy">
        <time className="sub" dateTime={item.event_date}>{dateFormat.format(new Date(item.event_date))}</time>
        <h3>{item.title}</h3>
      </div>
    </Link>
  </section>;
}

export async function uploadPhoto(file: File, csrf: string, fullSize = false) {
  const body = new FormData();
  body.append('photo', file);
  return api<{ id: string }>(fullSize ? '/media?full_size=true' : '/media', { method: 'POST', csrf, body });
}

export function History({ me }: { me: Me }) {
  const { state, search } = useLocation();
  const suggested = typeof state?.title === 'string' ? state.title : '';
  const [editor, setEditor] = useState<Memory | null | undefined>(suggested ? null : undefined);
  const [discussing, setDiscussing] = useState<Memory>();
  const memories = useInfiniteQuery(memoriesQuery);
  const linkedId = new URLSearchParams(search).get('memory');
  const linked = useQuery({
    queryKey: ['memories', 'entry', linkedId],
    queryFn: ({ signal }) => api<Memory>('/memories/' + encodeURIComponent(linkedId!), { signal }),
    enabled: Boolean(linkedId),
  });
  const page = memories.data?.pages.flat() ?? [];
  const entries = linked.data ? [linked.data, ...page.filter(item => item.id !== linkedId)] : page;
  return <>
    <header className="journal-head">
      <h1>История,<br />которую <em>пишем мы.</em></h1>
      <p className="sub">Моменты, к которым хочется возвращаться.</p>
    </header>
    <button className="secondary journal-create" onClick={() => setEditor(null)}>Сохранить новый момент</button>
    <h2 className="section-title">Фотодневник</h2>
    {memories.isPending && <Pending />}
    {memories.error && <Failure error={memories.error} retry={memories.refetch} />}
    {linkedId && linked.error && <Failure error={linked.error} retry={linked.refetch} />}
    {memories.isSuccess && entries.length === 0 && !linkedId && <p className="sub empty">Здесь будут ваши воспоминания.</p>}
    {entries.map((item, position) => (
      <article className="card memory-card" id={item.id === linkedId ? 'linked-memory' : undefined} key={item.id}>
        {item.photos.length > 0 && <MemoryPhotos key={item.photos.join(',')} item={item} first={position === 0} />}
        <div className="memory-copy">
          <time className="sub" dateTime={item.event_date}>{dateFormat.format(new Date(item.event_date))}</time>
          <h3>{item.title}</h3>
          {item.body && <p>{item.body}</p>}
          <div className="memory-actions">
            <MemoryReactions item={item} csrf={me.csrf_token} />
            <div className="memory-card-links">
              <button type="button" className="icon-btn" aria-label="Комментарии" onClick={() => setDiscussing(item)}><Icon name="comment" /></button>
              {item.owned && <button type="button" className="tiny" onClick={() => setEditor(item)}>Изменить</button>}
            </div>
          </div>
        </div>
      </article>
    ))}
    {memories.hasNextPage && <button type="button" className="secondary" disabled={memories.isFetchingNextPage} onClick={() => void memories.fetchNextPage()}>Ещё моменты</button>}
    {editor !== undefined && <MemoryEditor me={me} entry={editor} suggested={suggested} close={() => setEditor(undefined)} />}
    {discussing && <MemoryComments item={discussing} me={me} close={() => setDiscussing(undefined)} />}
  </>;
}

function MemoryComments({ item, me, close }: { item: Memory; me: Me; close: () => void }) {
  const [draft, setDraft] = useState('');
  const pendingWrite = useRef<{ body: string; key: string } | undefined>(undefined);
  const client = useQueryClient();
  const queryKey = ['memory-comments', item.id];
  const path = '/memories/' + item.id + '/comments';
  const comments = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam, signal }) => api<Comment[]>(path + (pageParam ? '?before=' + pageParam : ''), { signal }),
    initialPageParam: '',
    getNextPageParam: page => page.length === 20 ? page.at(-1)?.id : undefined,
  });
  const save = useMutation({
    mutationFn: (body: string) => {
      if (pendingWrite.current?.body !== body) pendingWrite.current = { body, key: crypto.randomUUID() };
      return api<Comment>(path, { method: 'POST', csrf: me.csrf_token, requestKey: pendingWrite.current.key, body: { body } });
    },
    onSuccess: async () => {
      setDraft('');
      pendingWrite.current = undefined;
      await client.invalidateQueries({ queryKey });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(path + '/' + id, { method: 'DELETE', csrf: me.csrf_token }),
    onSuccess: () => client.invalidateQueries({ queryKey }),
  });
  const entries = comments.data?.pages.flat() ?? [];
  return <Sheet title="Комментарии" close={close}>
    <p className="sub">{item.title}</p>
    <form className="form memory-comment-form" onSubmit={submitForm(() => {
      if (draft.trim() && !save.isPending) save.mutate(draft.trim());
    })}>
      <label>Комментарий<textarea name="comment" value={draft} onChange={event => setDraft(event.currentTarget.value)}
        maxLength={1000} required disabled={save.isPending} /></label>
      {save.error && <Failure error={save.error} />}
      <button className="primary" disabled={!draft.trim() || save.isPending}>Отправить комментарий</button>
    </form>
    {comments.isPending && <Pending />}
    {comments.error && <Failure error={comments.error} retry={comments.refetch} />}
    {remove.error && <Failure error={remove.error} />}
    {comments.isSuccess && !entries.length && <p className="sub">Комментариев пока нет.</p>}
    {entries.map(comment => <article key={comment.id} className="memory-comment">
      <header className="row">
        <strong className="grow">{comment.author_name}</strong>
        <time className="sub" dateTime={comment.created_at}>{commentTime.format(new Date(comment.created_at))}</time>
      </header>
      <p>{comment.body}</p>
      {comment.mine && <button type="button" className="tiny" disabled={remove.isPending}
        onClick={() => { if (confirm('Удалить этот комментарий?')) remove.mutate(comment.id); }}>Удалить комментарий</button>}
    </article>)}
    {comments.hasNextPage && <button type="button" className="secondary" disabled={comments.isFetchingNextPage}
      onClick={() => void comments.fetchNextPage()}>Ещё комментарии</button>}
  </Sheet>;
}

function MemoryReactions({ item, csrf }: { item: Memory; csrf: string }) {
  const [choosing, setChoosing] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const pickerId = useId();
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (reaction: Reaction | null) => api<Reactions>('/memories/' + item.id + '/reaction', {
      method: 'PUT', csrf, body: { reaction },
    }),
    onSuccess: reactions => {
      client.setQueryData<InfiniteData<Memory[]>>(memoriesQuery.queryKey, data => data && ({
        ...data,
        pages: data.pages.map(page => page.map(entry => entry.id === item.id ? { ...entry, reactions } : entry)),
      }));
      client.setQueryData<Memory>(['memories', 'entry', item.id], entry => entry && ({ ...entry, reactions }));
    },
  });
  const mine = save.isPending ? save.variables : item.reactions.mine;
  const partner = item.reactions.partner;

  useEffect(() => {
    if (choosing) picker.current?.querySelector('button')?.focus();
  }, [choosing]);

  function choose(reaction: Reaction) {
    setChoosing(false);
    toggle.current?.focus();
    save.mutate(reaction === mine ? null : reaction);
  }

  return <div className="memory-reactions">
    <div className="memory-reaction-bar" role="group" aria-label="Реакции">
      {reactionChoices.filter(choice => choice.id === mine || choice.id === partner).map(choice => (
        <button key={choice.id} type="button" className="memory-reaction-chip" disabled={save.isPending}
          aria-label={choice.label} aria-pressed={choice.id === mine} onClick={() => choose(choice.id)}>
          <span aria-hidden="true">{choice.emoji}</span>
          {choice.id === mine && choice.id === partner && <span>2</span>}
        </button>
      ))}
      <button type="button" className="icon-btn memory-reaction-toggle" ref={toggle}
        aria-label="Выбрать реакцию" aria-expanded={choosing} aria-controls={pickerId}
        onClick={() => setChoosing(current => !current)}><Icon name="smile" /></button>
    </div>
    <div className="memory-reaction-picker" id={pickerId} ref={picker} role="group" aria-label="Выбор реакции" hidden={!choosing}
      onKeyDown={event => {
        if (event.key !== 'Escape') return;
        setChoosing(false);
        toggle.current?.focus();
      }}>
      {reactionChoices.map(choice => <button key={choice.id} type="button" aria-label={choice.label} disabled={save.isPending}
        aria-pressed={choice.id === mine} onClick={() => choose(choice.id)}>{choice.emoji}</button>)}
    </div>
    {save.error && <p className="sub memory-reaction-error" role="alert">{save.error.message}</p>}
  </div>;
}

function MemoryPhotos({ item, first }: { item: Memory; first: boolean }) {
  const carousel = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const [openedAt, setOpenedAt] = useState<number>();
  const [near, setNear] = useState(first);
  const [quickPreviews, setQuickPreviews] = useState<Record<string, string | null>>({});
  const [requested, setRequested] = useState<string[]>([]);
  const [loaded, setLoaded] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const multiple = item.photos.length > 1;
  const photoKey = item.photos.join(',');
  const ready = item.photos.every(id => id in quickPreviews);
  const partial = item.photos.some(id => quickPreviews[id] === null && !loaded.includes(id));

  useEffect(() => {
    const element = carousel.current;
    if (near || !element) return;
    // Load the small set of previews as soon as the card nears the viewport, including the hidden slides.
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.disconnect();
      setNear(true);
    }, { root: element.closest('.tab-scroll'), rootMargin: '320px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [near]);

  useEffect(() => {
    if (!near || !multiple) return;
    const controller = new AbortController();
    const urls: string[] = [];
    let disposed = false;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    const requests = photoKey.split(',').map(async id => {
      try {
        const response = await fetch(photoUrl(id, 'thumbnail'), {
          cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
        });
        if (!response.ok) throw new Error('Photo thumbnail unavailable');
        const blob = await response.blob();
        if (disposed) return;
        const url = URL.createObjectURL(blob);
        urls.push(url);
        const photo = new Image();
        photo.src = url;
        await photo.decode();
        if (!disposed) setQuickPreviews(current => ({ ...current, [id]: url }));
      } catch {
        if (!disposed) setQuickPreviews(current => ({ ...current, [id]: null }));
      }
    });
    void Promise.all(requests).finally(() => clearTimeout(timeout));
    return () => {
      disposed = true;
      clearTimeout(timeout);
      controller.abort();
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [near, multiple, photoKey, attempt]);

  useEffect(() => {
    if (!multiple || !ready) return;
    const ids = photoKey.split(',');
    const nearby = ids.slice(Math.max(0, index - 1), index + 2);
    setRequested(current => {
      const missing = nearby.filter(id => !current.includes(id));
      return missing.length ? [...current, ...missing] : current;
    });
  }, [multiple, ready, photoKey, index]);

  const slides = item.photos.map((id, position) => (
    <button className="memory-cover" key={id} type="button" tabIndex={position === index ? 0 : -1}
      disabled={multiple && !ready}
      onClick={() => setOpenedAt(position)}
      aria-label={multiple ? `Открыть фото ${position + 1} из ${item.photos.length}: ${item.title}` : 'Открыть фотографии: ' + item.title}>
      {!multiple && <img src={photoUrl(id, 'card')} alt="" loading={first ? 'eager' : 'lazy'}
        fetchPriority={first && position === 0 ? 'high' : undefined} decoding="async" draggable={false} />}
      {multiple && !loaded.includes(id) && quickPreviews[id] && <img className="memory-thumbnail"
        src={quickPreviews[id]} alt="" draggable={false} />}
      {multiple && requested.includes(id) && <img className="memory-detail-preview" hidden={!loaded.includes(id)}
        src={photoUrl(id, 'card')} alt="" decoding="async" draggable={false}
        onLoad={() => setLoaded(current => current.includes(id) ? current : [...current, id])} />}
      {multiple && quickPreviews[id] === null && !loaded.includes(id) && <span className="sub">Превью недоступно</span>}
    </button>
  ));
  return <>
    {multiple ? <div className="memory-carousel" ref={carousel} role="group" aria-label={'Фотографии: ' + item.title}>
      <div className="memory-track" data-preparing={!ready} ref={track} onScroll={event => {
        const { scrollLeft, clientWidth } = event.currentTarget;
        if (clientWidth) setIndex(Math.max(0, Math.min(item.photos.length - 1, Math.round(scrollLeft / clientWidth))));
      }}>
        {slides}
      </div>
      <div className="memory-dots">
        {item.photos.map((id, position) => (
          <button key={id} type="button" aria-label={`Показать фото ${position + 1} из ${item.photos.length}`}
            disabled={!ready}
            aria-current={index === position ? 'true' : undefined}
            onClick={() => {
              const element = track.current;
              if (element) element.scrollTo({ left: position * element.clientWidth });
            }} />
        ))}
      </div>
      {near && !ready && <p className="sub memory-photo-status" role="status">Загружаем фотографии…</p>}
      {ready && partial && <button type="button" className="tiny memory-photo-status" onClick={() => {
        setQuickPreviews({});
        setRequested(current => current.filter(id => loaded.includes(id)));
        setAttempt(current => current + 1);
      }}>Повторить загрузку превью</button>}
    </div> : slides}
    {openedAt !== undefined && <Gallery item={item} thumbnails={quickPreviews}
      startAt={openedAt} close={() => setOpenedAt(undefined)} />}
  </>;
}

function Gallery({ item, thumbnails, startAt, close }: {
  item: Memory; thumbnails: Record<string, string | null>; startAt: number; close: () => void;
}) {
  const [index, setIndex] = useState(startAt);
  const id = item.photos[index];
  const switchPhoto = (change: number) => setIndex(current => Math.min(item.photos.length - 1, Math.max(0, current + change)));
  return <Sheet title={item.title} close={close} fullscreen>
    {id && <PhotoViewer key={id} src={photoUrl(id, 'original')} previewSrc={thumbnails[id] ?? photoUrl(id, 'card')}
      alt={`Фотография ${index + 1}`} onSwipe={switchPhoto} />}
    {item.photos.length > 1 && <div className="row gallery-controls">
      <button type="button" className="icon-btn" disabled={index === 0} onClick={() => switchPhoto(-1)} aria-label="Предыдущая фотография">‹</button>
      <span className="sub grow" aria-live="polite">{index + 1} из {item.photos.length}</span>
      <button type="button" className="icon-btn" disabled={index === item.photos.length - 1} onClick={() => switchPhoto(1)} aria-label="Следующая фотография">›</button>
    </div>}
    {id && <a className="tiny" href={photoUrl(id, 'original')} download={'only-us-' + (index + 1) + '.jpg'}>Скачать фото</a>}
  </Sheet>;
}

function MemoryEditor({ me, entry, suggested, close }: { me: Me; entry: Memory | null; suggested: string; close: () => void }) {
  const [images, setImages] = useState<ImageChoice[]>(() => entry?.photos.map(id => ({ id, preview: photoUrl(id) })) ?? []);
  const previews = useRef<string[]>([]);
  const uploads = useRef(new Map<File, string>());
  const requestKey = useRef(crypto.randomUUID());
  const client = useQueryClient();
  const photoHintId = useId();
  const [overLimit, setOverLimit] = useState(false);
  const [uploaded, setUploaded] = useState<number>();
  useEffect(() => () => previews.current.forEach(preview => URL.revokeObjectURL(preview)), []);

  function choosePhotos(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (!files.length) return;
    const room = MAX_PHOTOS - images.length;
    setOverLimit(files.length > room);
    const choices = files.slice(0, room).map(file => {
      const preview = URL.createObjectURL(file);
      previews.current.push(preview);
      return { file, preview };
    });
    setImages(current => [...current, ...choices]);
  }

  function removePhoto(image: ImageChoice) {
    if (image.file) {
      URL.revokeObjectURL(image.preview);
      previews.current = previews.current.filter(preview => preview !== image.preview);
      uploads.current.delete(image.file);
    }
    setOverLimit(false);
    setImages(current => current.filter(photo => photo !== image));
  }

  const newPhotos = images.filter(image => image.file).length;
  const save = useMutation({
    mutationFn: async (data: FormData | null) => {
      if (!data && entry) return api('/memories/' + entry.id + '?version=' + entry.version, { method: 'DELETE', csrf: me.csrf_token });
      if (!data) return;
      const photos: string[] = [];
      let completed = 0;
      if (newPhotos) setUploaded(0);
      for (const [position, image] of images.entries()) {
        if (image.id) photos.push(image.id);
        else if (image.file) {
          let id = uploads.current.get(image.file);
          if (!id) {
            try {
              id = (await uploadPhoto(image.file, me.csrf_token)).id;
              uploads.current.set(image.file, id);
            } catch (error) {
              if (!(error instanceof Error)) throw error;
              throw new Error(`Фото ${position + 1} (${image.file.name}). ${error.message}`, { cause: error });
            }
          }
          photos.push(id);
          setUploaded(++completed);
        }
      }
      return api('/memories' + (entry ? '/' + entry.id : ''), {
        method: entry ? 'PATCH' : 'POST',
        csrf: me.csrf_token,
        requestKey: requestKey.current,
        body: { title: field(data, 'title'), body: field(data, 'body'), event_date: field(data, 'date'), photos, version: entry?.version },
      });
    },
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['memories'] }); close(); },
    onError: () => { void client.invalidateQueries({ queryKey: ['memories'] }); },
    onSettled: () => setUploaded(undefined),
  });
  return <Sheet title={entry ? 'Изменить момент' : 'Новый момент'} close={close}>
    <form className="form" onSubmit={submitForm(data => save.mutate(data))}>
      <label>Название<input name="title" defaultValue={entry?.title ?? suggested} required maxLength={120} /></label>
      <label>Дата<input name="date" type="date" defaultValue={entry?.event_date ?? localDate()} required /></label>
      <label>Воспоминание<textarea name="body" defaultValue={entry?.body} maxLength={4000} /></label>
      {!!images.length && <div className="photo-grid">
        {images.map((image, index) => <div key={image.preview} className="photo-choice">
          <img src={image.preview} alt={`Фото ${index + 1}`} decoding="async" />
          <button type="button" className="icon-btn" disabled={save.isPending} aria-label={`Убрать фото ${index + 1}`}
            onClick={() => removePhoto(image)}>×</button>
        </div>)}
      </div>}
      <label className="photo-picker">
        <span className="photo-picker-action"><Icon name="photo" />Выбрать фотографии</span>
        <span className="sub" aria-hidden="true">{images.length} из {MAX_PHOTOS}</span>
        <input type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={images.length >= MAX_PHOTOS || save.isPending}
          aria-label="Фотографии" aria-describedby={photoHintId} onChange={choosePhotos} />
      </label>
      <p className="sub" id={photoHintId}>Можно выбрать сразу несколько фото из медиатеки. JPEG, PNG или WebP, до 15 МБ каждое.</p>
      {overLimit && <p className="sub" role="status">В один момент помещается шесть фото. Добавлены первые из выбранных.</p>}
      {uploaded !== undefined && <p className="sub" role="status">Загружено {uploaded} из {newPhotos} фото.</p>}
      {save.error && <Failure error={save.error} />}
      <button className="primary" disabled={save.isPending}>{save.isPending ? 'Сохраняем…' : 'Сохранить момент'}</button>
      {entry && <button type="button" className="secondary" disabled={save.isPending}
        onClick={() => { if (confirm('Удалить этот момент и его фотографии?')) save.mutate(null); }}>Удалить момент</button>}
      {entry && <Link className="tiny" to="/history" onClick={close}>Фотодневник</Link>}
    </form>
  </Sheet>;
}
