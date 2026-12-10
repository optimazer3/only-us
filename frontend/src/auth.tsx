import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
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
    </section>
  );
}

export function AcceptInvite() {
  const hash = new URLSearchParams(location.hash.slice(1));
  const token = hash.get('token') ?? '';
  const accept = useSignIn('/invites/accept');
  return (
    <section>
      <Heading title="Присоединиться">Создайте свой аккаунт в общем пространстве.</Heading>
      {token ? (
        <form className="card form" onSubmit={submitForm(data => accept.mutate({
          token, login: field(data, 'login'), display_name: field(data, 'name'),
          password: field(data, 'password'), consent: data.has('consent'),
        }))}>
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
          <button className="primary" disabled={accept.isPending}>Присоединиться</button>
        </form>
      ) : <p className="sub">Откройте ссылку-приглашение, чтобы подключиться к паре.</p>}
      <Link className="tiny" to="/login">Войти в свой аккаунт</Link>
    </section>
  );
}
