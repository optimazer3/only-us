export type Theme = 'system' | 'dark' | 'light';

export interface Me {
  display_name: string;
  avatar_media_id?: string | null;
  theme: Theme;
  slot: 1 | 2;
  csrf_token: string;
}

export interface Couple {
  title: string | null;
  relationship_date: string | null;
  timezone: string;
  partner_name: string | null;
  partner_avatar?: string | null;
  days_together: number | null;
  server_now: string;
}

export interface Invite {
  token: string;
  expires_at: string;
}

export interface Session {
  id: string;
  created_at: string;
  last_used_at: string;
  current: boolean;
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly version?: number, readonly retryAfter?: number) {
    super(message);
  }
}

interface ApiOptions {
  method?: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: object | FormData;
  csrf?: string;
  requestKey?: string;
  signal?: AbortSignal;
}

export async function api<T = void>(path: string, options: ApiOptions = {}): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' });
  const form = options.body instanceof FormData;
  if (options.body && !form) headers.set('Content-Type', 'application/json');
  if (options.csrf) headers.set('X-CSRF-Token', options.csrf);
  if (options.requestKey) headers.set('Idempotency-Key', options.requestKey);

  let response: Response;
  try {
    response = await fetch('/api/v1' + path, {
      method: options.method ?? 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers,
      signal: options.signal,
      body: form ? options.body as FormData : options.body ? JSON.stringify(options.body) : undefined,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new Error('Не удалось подключиться. Попробуйте ещё раз.');
  }
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const retry = response.headers.get('Retry-After');
    const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : undefined;
    throw new ApiError(response.status, body?.message ?? 'Сервис временно недоступен', body?.version, seconds);
  }
  if (response.status === 204) return undefined as T;
  const content = await response.text();
  return content ? JSON.parse(content) as T : undefined as T;
}
