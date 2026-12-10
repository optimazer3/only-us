import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Me } from './api';
import { Failure, Pending, Sheet, field, submitForm } from './components';
import { meQuery } from './data';

type Preferences = {
  enabled: boolean; signals: boolean; touch: boolean; letters: boolean; daily: boolean; meetings: boolean;
  timezone: string; quiet_start: string | null; quiet_end: string | null; meeting_minutes: number;
};
type PushSettings = { public_key: string | null; device_registered: boolean; preferences: Preferences };
const categories = { signals: 'Объятия и «Скучаю»', touch: 'Касания', letters: 'Послания', daily: 'Вопрос и ритуал дня', meetings: 'Встречи' };
const settingsKey = ['push-settings'];

function keyBytes(key: string) {
  const base64 = key.replaceAll('-', '+').replaceAll('_', '/');
  return Uint8Array.from(atob(base64), character => character.charCodeAt(0));
}

export function NotificationSettings({ me }: { me: Me }) {
  const [opened, setOpened] = useState(false);
  return <>
    <button className="listrow settings-link" type="button" onClick={() => setOpened(true)}>Настройки уведомлений</button>
    {opened && <Sheet title="Уведомления" close={() => setOpened(false)}><PushForm me={me} /></Sheet>}
  </>;
}

function PushForm({ me }: { me: Me }) {
  const client = useQueryClient();
  const settings = useQuery({ queryKey: settingsKey, queryFn: ({ signal }) => api<PushSettings>('/push/settings', { signal }) });
  const result = settings.data;
  const refresh = () => client.invalidateQueries({ queryKey: settingsKey });
  const save = useMutation({
    mutationFn: (preferences: Preferences) => api('/push/settings', { method: 'PUT', csrf: me.csrf_token, body: preferences }),
    onSuccess: refresh,
  });
  const browserSupported = 'Notification' in window && 'PushManager' in window && 'serviceWorker' in navigator;
  const device = useMutation({
    mutationFn: async (enable: boolean) => {
      if (!result || !browserSupported) return;
      if (!enable) {
        await api('/push/subscriptions', { method: 'DELETE', csrf: me.csrf_token });
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        await subscription?.unsubscribe();
        return;
      }
      if (!result.public_key) return;
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Разреши уведомления в настройках браузера или системы.');
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration?.active) throw new Error('Приложение ещё устанавливается. Обнови страницу и попробуй снова.');
      const key = keyBytes(result.public_key);
      let subscription = await registration.pushManager.getSubscription();
      const currentKey = subscription?.options.applicationServerKey;
      if (subscription && (!currentKey || new Uint8Array(currentKey).some((value, index) => value !== key[index]) ||
        currentKey.byteLength !== key.byteLength)) {
        await subscription.unsubscribe();
        subscription = null;
      }
      subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      await api('/push/subscriptions', { method: 'POST', csrf: me.csrf_token, body: subscription.toJSON() });
      if (!result.preferences.enabled) {
        await api('/push/settings', { method: 'PUT', csrf: me.csrf_token, body: { ...result.preferences, enabled: true } });
      }
    },
    onSettled: refresh,
  });
  if (settings.isPending) return <Pending />;
  if (!result || settings.error) return settings.error && <Failure error={settings.error} retry={settings.refetch} />;
  const preferences = result.preferences;
  const zones = [...new Set([preferences.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone, 'UTC', ...Intl.supportedValuesOf('timeZone')])];
  return <>
    {result.public_key && browserSupported ? <button className="secondary" type="button" disabled={device.isPending}
      onClick={() => device.mutate(!result.device_registered)}>{result.device_registered ? 'Отключить на этом устройстве' : 'Включить на этом устройстве'}</button>
      : result.public_key ? <p className="sub">На iPhone сначала добавь Only Us на экран «Домой» и открой с иконки.</p>
        : <p className="sub">На сервере пока не настроена доставка push.</p>}
    {device.error && <Failure error={device.error} />}
    <form className="form" key={JSON.stringify(preferences)} onSubmit={submitForm(data => {
      save.mutate({
        enabled: data.has('enabled'), signals: data.has('signals'), touch: data.has('touch'), letters: data.has('letters'),
        daily: data.has('daily'), meetings: data.has('meetings'), timezone: field(data, 'timezone'),
        quiet_start: field(data, 'quiet_start') ? field(data, 'quiet_start') + ':00' : null,
        quiet_end: field(data, 'quiet_end') ? field(data, 'quiet_end') + ':00' : null,
        meeting_minutes: Number(field(data, 'meeting_minutes')),
      });
    })}>
      <label className="row check-label"><input type="checkbox" name="enabled" defaultChecked={preferences.enabled} />Push на всех подключённых устройствах</label>
      <fieldset className="form"><legend>Категории push</legend>
        {Object.entries(categories).map(([id, label]) => <label className="row check-label" key={id}>
          <input type="checkbox" name={id} defaultChecked={preferences[id as keyof typeof categories]} />{label}
        </label>)}
      </fieldset>
      <fieldset className="form"><legend>Тихие часы</legend>
        <label>С<input type="time" name="quiet_start" defaultValue={preferences.quiet_start?.slice(0, 5)} /></label>
        <label>До<input type="time" name="quiet_end" defaultValue={preferences.quiet_end?.slice(0, 5)} /></label>
        <label>Часовой пояс<select name="timezone" defaultValue={preferences.timezone}>{zones.map(zone => <option key={zone}>{zone}</option>)}</select></label>
      </fieldset>
      <label>Второе напоминание о встрече<select name="meeting_minutes" defaultValue={preferences.meeting_minutes}>
        {[15, 30, 60, 120].map(value => <option key={value} value={value}>За {value} мин</option>)}
      </select></label>
      {save.error && <Failure error={save.error} />}
      {save.isSuccess && <p className="sub" role="status">Настройки сохранены.</p>}
      <button className="primary" disabled={save.isPending || device.isPending}>Сохранить</button>
    </form>
  </>;
}

type Deletion = { mine: boolean; partner: boolean; deleted: boolean };

export function PrivacySettings({ me, paired }: { me: Me; paired: boolean }) {
  const client = useQueryClient();
  const [mode, setMode] = useState<'account' | 'pair'>();
  const deletionKey = ['deletion'];
  const status = useQuery({
    queryKey: deletionKey, queryFn: ({ signal }) => api<Deletion>('/couple/deletion', { signal }), enabled: paired && !!mode,
  });
  const change = useMutation({
    mutationFn: ({ action, password }: { action: 'account' | 'pair' | 'cancel'; password?: string }) => api<Deletion | undefined>(
      action === 'account' ? '/me/delete' : '/couple/deletion',
      { method: action === 'cancel' ? 'DELETE' : 'POST', csrf: me.csrf_token, body: password ? { password } : undefined }),
    onSuccess: async (result, { action }) => {
      if (action === 'account' || result?.deleted) {
        await client.cancelQueries();
        client.setQueryData(meQuery.queryKey, null);
        return;
      }
      await client.invalidateQueries({ queryKey: deletionKey });
      setMode(undefined);
    },
  });
  return <>
    <h2 className="section-title">Данные</h2>
    <a className="listrow text-link" href="/api/v1/me/export" download>Скачать архив записей (JSON)</a>
    {paired && <button className="listrow settings-link" type="button" onClick={() => { change.reset(); setMode('pair'); }}>Удалить пространство для двоих</button>}
    <button className="listrow settings-link" type="button" onClick={() => { change.reset(); setMode('account'); }}>Удалить мой аккаунт</button>
    {mode && <Sheet title={mode === 'pair' ? 'Удалить пространство' : 'Удалить аккаунт'} close={() => setMode(undefined)}>
      {mode === 'pair' && status.isPending && <Pending />}
      {mode === 'pair' && status.error && <Failure error={status.error} retry={status.refetch} />}
      {mode === 'pair' && status.data?.mine && <div className="form">
        <p>Твоё подтверждение сохранено. У партнёра есть 24 часа, чтобы подтвердить со своей стороны.</p>
        <button className="secondary" type="button" disabled={change.isPending} onClick={() => change.mutate({ action: 'cancel' })}>Отозвать подтверждение</button>
      </div>}
      {(mode === 'account' || (status.data && !status.data.mine)) &&
        <form className="form" onSubmit={submitForm(data => change.mutate({ action: mode, password: field(data, 'password') }))}>
          <p>{mode === 'pair' ? status.data?.partner
            ? 'Партнёр уже подтвердил. После твоего подтверждения оба аккаунта и общие записи будут удалены.'
            : 'Аккаунты и общие записи будут удалены после подтверждения обоими участниками в течение 24 часов.'
            : 'Твой аккаунт, фотографии и записи будут удалены. Это действие нельзя отменить.'}</p>
          <label>Пароль<input name="password" type="password" autoComplete="current-password" required /></label>
          <label className="row check-label"><input type="checkbox" required />Подтверждаю удаление</label>
          <button className="secondary" disabled={change.isPending}>{mode === 'account' ? 'Удалить аккаунт' : 'Подтвердить удаление пары'}</button>
        </form>}
      {change.error && <Failure error={change.error} />}
    </Sheet>}
  </>;
}
