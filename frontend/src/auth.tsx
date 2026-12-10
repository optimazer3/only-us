import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { api } from './api';
import { Consent, Failure, Heading, field, submitForm } from './components';
import { meQuery } from './data';

function useSignIn(path: string, target = '/') {
  const client = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    gcTime: 0,
    mutationFn: (body: object) => api(path, { method: 'POST', body }),
    onSuccess: async () => {
      await client.resetQueries(meQuery);
      navigate(target, { replace: true });
    },
  });
}

export function Login({ target }: { target: string }) {
  const signIn = useSignIn('/auth/login', target);
  return (
    <section>
      <Heading title="Войти в Only Us" />
      <form className="card form" onSubmit={submitForm(data => signIn.mutate({
        login: field(data, 'login'), password: field(data, 'password'),
      }))}>
        <label>Логин<input name="login" autoComplete="username" required maxLength={32} /></label>
        <label>Пароль<input name="password" type="password" autoComplete="current-password" required /></label>
        {signIn.error && <Failure error={signIn.error} />}
        <button className="primary" disabled={signIn.isPending}>Войти</button>
      </form>
      <Link className="tiny" to="/register">Создать аккаунт</Link>
    </section>
  );
}

export function Registration({ kind }: { kind: 'first' | 'partner' }) {
  const { hash: fragment } = useLocation();
  const hash = new URLSearchParams(fragment.slice(1));
  const token = hash.get('token') ?? '';
  const first = kind === 'first';
  const accept = useSignIn(first ? '/auth/register' : '/invites/accept');
  return (
    <section>
      <Heading title={first ? 'Регистрация' : 'Присоединиться'}>
        {first ? 'Создайте первый аккаунт в Only Us.' : 'Создайте свой аккаунт в общем пространстве.'}
      </Heading>
      {first || token ? (
        <form className="card form" onSubmit={submitForm(data => accept.mutate({
          token: token || field(data, 'token').trim(), login: field(data, 'login'), display_name: field(data, 'name'),
          password: field(data, 'password'), consent: data.has('consent'),
        }))}>
          {!token && <label>
            Код настройки
            <input name="token" type="password" autoComplete="off" required maxLength={43} />
            <span className="sub">Получите одноразовую ссылку настройки у владельца Only Us.</span>
          </label>}
          <label>Имя<input name="name" autoComplete="nickname" required maxLength={60} /></label>
          <label>
            Логин
            <input name="login" autoComplete="username" autoCapitalize="none" spellCheck={false} required minLength={3} maxLength={32} />
          </label>
          <label>
            Пароль
            <input name="password" type="password" autoComplete="new-password" required minLength={12} />
            <span className="sub">От 12 символов.</span>
          </label>
          <Consent />
          {accept.error && <Failure error={accept.error} />}
          <button className="primary" disabled={accept.isPending}>{first ? 'Создать аккаунт' : 'Присоединиться'}</button>
        </form>
      ) : <p className="sub">Откройте ссылку-приглашение, чтобы подключиться к паре.</p>}
      <Link className="tiny" to="/login">Войти в свой аккаунт</Link>
    </section>
  );
}
