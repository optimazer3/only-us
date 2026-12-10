import { queryOptions } from '@tanstack/react-query';
import { api, ApiError, type Couple, type Me, type Session } from './api';

export const meQuery = queryOptions({
  queryKey: ['me'],
  queryFn: async ({ signal }) => {
    try {
      return await api<Me>('/me', { signal });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }
  },
});

export const coupleQuery = queryOptions({
  queryKey: ['couple'],
  queryFn: ({ signal }) => api<Couple>('/couple', { signal }),
  refetchOnWindowFocus: 'always',
  refetchInterval: 60_000,
});

export const sessionsQuery = queryOptions({
  queryKey: ['sessions'],
  queryFn: ({ signal }) => api<Session[]>('/sessions', { signal }),
});
