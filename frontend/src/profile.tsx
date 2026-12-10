import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, type Couple, type Invite, type Me, type Theme } from './api';
import { Avatar, Consent, Failure, Heading, Pending, field, submitForm } from './components';
import { coupleQuery, meQuery, sessionsQuery } from './data';
import { uploadPhoto } from './history';
import { NotificationSettings, PrivacySettings } from './release-settings';

const themeLabels: Record<Theme, string> = { system: 'Системная', dark: 'Тёмная', light: 'Светлая' };
const shortDateTime = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'short' });

export function Profile({ me }: { me: Me }) {
  const client = useQueryClient();
  const couple = useQuery(coupleQuery);
  const sessions = useQuery(sessionsQuery);
  const usage = useQuery({
    queryKey: ['media-usage'],
    queryFn: ({ signal }) => api<{ used_bytes: number; quota_bytes: number }>('/media/usage', { signal }),
  });
  const avatar = useMutation({
    mutationFn: async (file: File | null) => {
      const mediaId = file ? (await uploadPhoto(file, me.csrf_token)).id : null;
      return api('/me/avatar', { method: 'PUT', csrf: me.csrf_token, body: { media_id: mediaId } });
    },
    onSuccess: () => { void client.invalidateQueries(meQuery); void client.invalidateQueries({ queryKey: ['media-usage'] }); },
  });
  const change = useMutation({
    mutationFn: (body: { display_name: string } | { theme: Theme }) =>
      api('/me', { method: 'PATCH', csrf: me.csrf_token, body }),
    onSuccess: () => client.invalidateQueries(meQuery),
  });
  const leave = useMutation({
    mutationFn: (sessionId: string | null) => sessionId ?
      api('/sessions/' + sessionId, { method: 'DELETE', csrf: me.csrf_token }) :
      api('/auth/logout', { method: 'POST', csrf: me.csrf_token }),
    onSuccess: async (_, sessionId) => {
      if (sessionId) return client.invalidateQueries(sessionsQuery);
      await client.cancelQueries();
      client.setQueryData(meQuery.queryKey, null);
      client.removeQueries({ predicate: query => query.queryKey[0] !== meQuery.queryKey[0] });
      client.getMutationCache().clear();
    },
  });

  return (
    <>
      <Heading title="Наше пространство">Только для нас двоих.</Heading>
      <section className="card">
        <form className="form" onSubmit={submitForm(data => change.mutate({ display_name: field(data, 'name') }))}>
          <div className="row">
            <Avatar name={me.display_name} media={me.avatar_media_id} />
            <label className="grow">
              Твой профиль
              <input key={me.display_name} name="name" aria-label="Имя" defaultValue={me.display_name} required maxLength={60} />
            </label>
          </div>
          <button className="secondary" disabled={change.isPending}>Сохранить имя</button>
        </form>
        <div className="form avatar-form">
          <label>Фотография профиля<input type="file" accept="image/jpeg,image/png,image/webp" disabled={avatar.isPending} onChange={event => {
            const file = event.currentTarget.files?.[0];
            if (file) avatar.mutate(file);
            event.currentTarget.value = '';
          }} /></label>
          {me.avatar_media_id && <button type="button" className="tiny" disabled={avatar.isPending} onClick={() => avatar.mutate(null)}>Убрать фотографию</button>}
          {avatar.error && <Failure error={avatar.error} />}
        </div>
        {couple.data?.partner_name && <div className="listrow"><Avatar name={couple.data.partner_name} media={couple.data.partner_avatar} partner /><span className="grow">{couple.data.partner_name}</span></div>}
      </section>
      <h2 className="section-title">Оформление</h2>
      <div className="card">
        <div className="seg" role="group" aria-label="Цветовая тема">
          {(Object.keys(themeLabels) as Theme[]).map(theme => (
            <button type="button" key={theme} aria-pressed={me.theme === theme} disabled={change.isPending}
              onClick={() => change.mutate({ theme })}>{themeLabels[theme]}</button>
          ))}
        </div>
      </div>
      {change.error && <Failure error={change.error} />}
      <h2 className="section-title">Настройки</h2>
      <Link className="listrow text-link" to="/setup">Настройки пары</Link>
      <NotificationSettings me={me} />
      <details className="card">
        <summary>Установить Only Us</summary>
        <p className="sub">На iPhone открой сайт в Safari, нажми «Поделиться» и «На экран “Домой”». Включи открытие как веб-приложения и нажми «Добавить».</p>
        <p className="sub">В других браузерах используй команду установки приложения в меню.</p>
      </details>
      {usage.data && <p className="sub listrow">Фото занимают {Math.ceil(usage.data.used_bytes / 1048576)} МБ из {Math.round(usage.data.quota_bytes / 1073741824)} ГБ</p>}
      <h2 className="section-title">Сессии</h2>
      {sessions.isPending && <Pending />}
      {sessions.error && <Failure error={sessions.error} retry={sessions.refetch} />}
      {sessions.data?.map(session => (
        <div className="listrow" key={session.id}>
          <span className="grow">
            {session.current ? 'Текущая сессия' : 'Другой вход'}
            <span className="sub block">Активность {shortDateTime.format(new Date(session.last_used_at))}</span>
          </span>
          {!session.current && <button className="tiny" disabled={leave.isPending}
            onClick={() => leave.mutate(session.id)}>Завершить</button>}
        </div>
      ))}
      {leave.error && <Failure error={leave.error} />}
      <PrivacySettings me={me} paired={Boolean(couple.data?.partner_name)} />
      <button className="secondary sign-out" disabled={leave.isPending} onClick={() => leave.mutate(null)}>Выйти</button>
    </>
  );
}

export function Setup({ me }: { me: Me }) {
  const couple = useQuery(coupleQuery);
  return (
    <>
      <Heading title="Настройки пары" />
      {couple.isPending && <Pending />}
      {couple.error && <Failure error={couple.error} retry={couple.refetch} />}
      {couple.data && (
        <>
          <PairForm me={me} couple={couple.data} />
          {me.slot === 1 && !couple.data.partner_name && <InviteForm me={me} />}
        </>
      )}
      <Link className="tiny" to="/profile">Вернуться в профиль</Link>
    </>
  );
}

function PairForm({ me, couple }: { me: Me; couple: Couple }) {
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: (body: object) => api('/couple', { method: 'PATCH', csrf: me.csrf_token, body }),
    onSuccess: () => client.invalidateQueries(coupleQuery),
  });
  const suggestedZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timezones = [...new Set([couple.timezone, suggestedZone, 'UTC', ...Intl.supportedValuesOf('timeZone')])];
  return (
    <form className="card form" onSubmit={submitForm(data => change.mutate({
      title: field(data, 'title').trim() || null,
      relationship_date: field(data, 'date') || null,
      timezone: field(data, 'timezone'),
    }))}>
      <label>Название<input name="title" defaultValue={couple.title ?? ''} maxLength={80} /></label>
      <label>Дата начала отношений<input name="date" type="date" defaultValue={couple.relationship_date ?? ''} /></label>
      <label>
        Часовой пояс пары
        <select name="timezone" defaultValue={couple.timezone}>
          {timezones.map(zone => <option key={zone}>{zone}</option>)}
        </select>
      </label>
      {change.error && <Failure error={change.error} />}
      {change.isSuccess && <p className="sub" role="status">Настройки сохранены.</p>}
      <button className="primary" disabled={change.isPending}>Сохранить настройки</button>
    </form>
  );
}

function InviteForm({ me }: { me: Me }) {
  const [invite, setInvite] = useState<Invite | null>(null);
  const [status, setStatus] = useState('');
  const create = useMutation({
    mutationFn: (consent: boolean) => api<Invite>('/invites', { method: 'POST', csrf: me.csrf_token, body: { consent } }),
    onSuccess: result => {
      setInvite(result);
      setStatus('');
    },
  });
  const revoke = useMutation({
    mutationFn: () => api('/invites/current', { method: 'DELETE', csrf: me.csrf_token }),
    onSuccess: () => {
      setInvite(null);
      setStatus('Приглашение отозвано.');
    },
  });
  const link = invite ? new URL('/invite#token=' + invite.token, location.origin).href : '';
  const error = create.error ?? revoke.error;

  return (
    <section>
      <h2 className="section-title">Пригласить партнёра</h2>
      <div className="card form">
        {!invite && <form className="form" onSubmit={submitForm(data => create.mutate(data.has('consent')))}>
          <Consent />
          <button className="primary" disabled={create.isPending || revoke.isPending}>Создать приглашение</button>
        </form>}
        {invite && <>
          <label>Ссылка-приглашение<input readOnly value={link} onFocus={event => event.currentTarget.select()} /></label>
          <p className="sub">Ссылка действует до {shortDateTime.format(new Date(invite.expires_at))} для одного входа.</p>
          <button className="primary" onClick={async () => {
            try {
              await navigator.clipboard.writeText(link);
              setStatus('Ссылка скопирована.');
            } catch {
              setStatus('Ссылку можно скопировать из поля вручную.');
            }
          }}>Скопировать ссылку</button>
        </>}
        <button className="secondary" disabled={revoke.isPending || create.isPending} onClick={() => revoke.mutate()}>Отозвать приглашение</button>
        {status && <p className="sub" role="status">{status}</p>}
        {error && <Failure error={error} />}
      </div>
    </section>
  );
}
