import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { api, type Me } from './api';
import { Failure, Pending, Sheet, field, localDate, photoUrl, submitForm } from './components';

type Memory = {
  id: string;
  title: string;
  body: string;
  event_date: string;
  version: number;
  owned: boolean;
  photos: string[];
};

interface ImageChoice { preview: string; id?: string; file?: File }
const dateFormat = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeZone: 'UTC' });

export function LatestMemory() {
  const query = useQuery({ queryKey: ['memories', 'latest'], queryFn: ({ signal }) => api<Memory[]>('/memories?limit=1', { signal }) });
  const item = query.data?.[0];
  return item && <section>
    <h2 className="section-title">Последний момент</h2>
    <Link className="card memory-card text-link" to="/history">
      {item.photos[0] && <span className="memory-cover"><img src={photoUrl(item.photos[0])} alt="" loading="lazy" /></span>}
      <div className="memory-copy">
        <time className="sub" dateTime={item.event_date}>{dateFormat.format(new Date(item.event_date))}</time>
        <h3>{item.title}</h3>
      </div>
    </Link>
  </section>;
}

export async function uploadPhoto(file: File, csrf: string) {
  const body = new FormData();
  body.append('photo', file);
  return api<{ id: string }>('/media', { method: 'POST', csrf, body });
}

export function History({ me }: { me: Me }) {
  const { state } = useLocation();
  const suggested = typeof state?.title === 'string' ? state.title : '';
  const [editor, setEditor] = useState<Memory | null | undefined>(suggested ? null : undefined);
  const [detail, setDetail] = useState<Memory>();
  const memories = useInfiniteQuery({
    queryKey: ['memories'],
    queryFn: ({ pageParam, signal }) => api<Memory[]>('/memories' + (pageParam ? '?before=' + pageParam : ''), { signal }),
    initialPageParam: '',
    getNextPageParam: page => page.length === 20 ? page.at(-1)?.id : undefined,
  });
  const entries = memories.data?.pages.flat() ?? [];
  return <>
    <header className="journal-head">
      <h1>История,<br />которую <em>пишем мы.</em></h1>
      <p className="sub">Моменты, к которым хочется возвращаться.</p>
    </header>
    <button className="secondary journal-create" onClick={() => setEditor(null)}>Сохранить новый момент</button>
    <h2 className="section-title">Фотодневник</h2>
    {memories.isPending && <Pending />}
    {memories.error && <Failure error={memories.error} retry={memories.refetch} />}
    {memories.isSuccess && entries.length === 0 && <p className="sub empty">Здесь будут ваши воспоминания.</p>}
    {entries.map(item => (
      <article className="card memory-card" key={item.id}>
        {item.photos[0] && <button className="memory-cover" type="button" onClick={() => setDetail(item)} aria-label={'Открыть фотографии: ' + item.title}>
          <img src={photoUrl(item.photos[0])} alt="" loading="lazy" />
          {item.photos.length > 1 && <span className="memory-count">{item.photos.length} фото</span>}
        </button>}
        <div className="memory-copy">
          <time className="sub" dateTime={item.event_date}>{dateFormat.format(new Date(item.event_date))}</time>
          <h3>{item.title}</h3>
          {item.body && <p>{item.body}</p>}
          {item.owned && <button type="button" className="tiny" onClick={() => setEditor(item)}>Изменить</button>}
        </div>
      </article>
    ))}
    {memories.hasNextPage && <button type="button" className="secondary" disabled={memories.isFetchingNextPage} onClick={() => void memories.fetchNextPage()}>Ещё моменты</button>}
    {detail && <Gallery item={detail} close={() => setDetail(undefined)} />}
    {editor !== undefined && <MemoryEditor me={me} entry={editor} suggested={suggested} close={() => setEditor(undefined)} />}
  </>;
}

function Gallery({ item, close }: { item: Memory; close: () => void }) {
  const [index, setIndex] = useState(0);
  const start = useRef<number | null>(null);
  const id = item.photos[index];
  const switchPhoto = (change: number) => setIndex(current => Math.min(item.photos.length - 1, Math.max(0, current + change)));
  return <Sheet title={item.title} close={close} fullscreen>
    {id && <img className="gallery-image" draggable={false} src={photoUrl(id, false)} alt={`Фотография ${index + 1}`}
      onPointerDown={event => { start.current = event.clientX; event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerUp={event => {
        if (start.current === null) return;
        const distance = event.clientX - start.current;
        if (Math.abs(distance) > 40) switchPhoto(distance > 0 ? -1 : 1);
        start.current = null;
      }}
      onPointerCancel={() => { start.current = null; }} />}
    {item.photos.length > 1 && <div className="row gallery-controls">
      <button type="button" className="icon-btn" disabled={index === 0} onClick={() => switchPhoto(-1)} aria-label="Предыдущая фотография">‹</button>
      <span className="sub grow" aria-live="polite">{index + 1} из {item.photos.length}</span>
      <button type="button" className="icon-btn" disabled={index === item.photos.length - 1} onClick={() => switchPhoto(1)} aria-label="Следующая фотография">›</button>
    </div>}
    {id && <a className="tiny" href={photoUrl(id, false)} download={'only-us-' + (index + 1) + '.jpg'}>Скачать фото</a>}
  </Sheet>;
}

function MemoryEditor({ me, entry, suggested, close }: { me: Me; entry: Memory | null; suggested: string; close: () => void }) {
  const [images, setImages] = useState<ImageChoice[]>(() => entry?.photos.map(id => ({ id, preview: photoUrl(id) })) ?? []);
  const previews = useRef<string[]>([]);
  const uploads = useRef(new Map<File, string>());
  const requestKey = useRef(crypto.randomUUID());
  const client = useQueryClient();
  useEffect(() => () => previews.current.forEach(preview => URL.revokeObjectURL(preview)), []);
  const save = useMutation({
    mutationFn: async (data: FormData | null) => {
      if (!data && entry) return api('/memories/' + entry.id + '?version=' + entry.version, { method: 'DELETE', csrf: me.csrf_token });
      if (!data) return;
      const photos: string[] = [];
      for (const image of images) {
        if (image.id) photos.push(image.id);
        else if (image.file) {
          let id = uploads.current.get(image.file);
          if (!id) {
            id = (await uploadPhoto(image.file, me.csrf_token)).id;
            uploads.current.set(image.file, id);
          }
          photos.push(id);
        }
      }
      return api('/memories' + (entry ? '/' + entry.id : ''), {
        method: entry ? 'PATCH' : 'POST',
        csrf: me.csrf_token,
        requestKey: requestKey.current,
        body: { title: field(data, 'title'), body: field(data, 'body'), event_date: field(data, 'date'), photos, version: entry?.version },
      });
    },
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['memories'] }); void client.invalidateQueries({ queryKey: ['media-usage'] }); close(); },
    onError: () => { void client.invalidateQueries({ queryKey: ['memories'] }); },
  });
  return <Sheet title={entry ? 'Изменить момент' : 'Новый момент'} close={close}>
    <form className="form" onSubmit={submitForm(data => save.mutate(data))}>
      <label>Название<input name="title" defaultValue={entry?.title ?? suggested} required maxLength={120} /></label>
      <label>Дата<input name="date" type="date" defaultValue={entry?.event_date ?? localDate()} required /></label>
      <label>Воспоминание<textarea name="body" defaultValue={entry?.body} maxLength={4000} /></label>
      {!!images.length && <div className="photo-grid">
        {images.map((image, index) => <div key={image.preview} className="photo-choice">
          <img src={image.preview} alt={`Фото ${index + 1}`} />
          <button type="button" className="icon-btn" disabled={save.isPending} aria-label={`Убрать фото ${index + 1}`}
            onClick={() => setImages(current => current.filter(photo => photo !== image))}>×</button>
        </div>)}
      </div>}
      <label>Фотографии
        <input type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={images.length === 6 || save.isPending} onChange={event => {
          const choices = Array.from(event.currentTarget.files ?? []).slice(0, 6 - images.length).map(file => {
            const preview = URL.createObjectURL(file);
            previews.current.push(preview);
            return { file, preview };
          });
          setImages(current => [...current, ...choices].slice(0, 6));
          event.currentTarget.value = '';
        }} />
      </label>
      <p className="sub">До шести фото в формате JPEG, PNG или WebP, до 15 МБ каждое.</p>
      {save.error && <Failure error={save.error} />}
      <button className="primary" disabled={save.isPending}>{save.isPending ? 'Сохраняем…' : 'Сохранить момент'}</button>
      {entry && <button type="button" className="secondary" disabled={save.isPending}
        onClick={() => { if (confirm('Удалить этот момент и его фотографии?')) save.mutate(null); }}>Удалить момент</button>}
      {entry && <Link className="tiny" to="/history" onClick={close}>Фотодневник</Link>}
    </form>
  </Sheet>;
}
