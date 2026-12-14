import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';

const keys: Record<string, string[]> = {
  'profile.updated': ['me', 'couple'],
  'couple.updated': ['me', 'couple', 'presence', 'deletion', 'home', 'meeting', 'events', 'wishes', 'memories', 'touch', 'letters', 'question', 'ritual', 'notifications', 'chat-messages'],
  'session.updated': ['me', 'sessions'],
  'meeting.updated': ['events', 'meeting'],
  'wish.updated': ['wishes'],
  'memory.updated': ['memories', 'memory-comments'],
  'memory.created': ['memories', 'notifications'],
  'memory.comment': ['memory-comments'],
  'chat.updated': ['chat-messages', 'notifications'],
  'chat.reaction': ['chat-messages'],
  'presence.changed': ['presence'],
  'signal.created': ['notifications', 'signal-cooldowns'],
  'touch.updated': ['touch', 'notifications'],
  'letter.updated': ['letters', 'notifications'],
  'mood.updated': ['moods'],
  'question.updated': ['question', 'notifications'],
  'ritual.updated': ['ritual', 'notifications'],
  'notification.updated': ['notifications'],
};

export function useRealtime(session: string | undefined) {
  const client = useQueryClient();
  useEffect(() => {
    if (!session) return;
    let disposed = false;
    let retries = 0;
    let socket: WebSocket | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;

    function connect() {
      if (disposed || document.hidden || !navigator.onLine || socket) return;
      const url = new URL('/api/v1/ws', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(url);
      socket = ws;
      ws.addEventListener('open', () => {
        if (socket !== ws) return;
        retries = 0;
        ws.send('active');
        heartbeat = setInterval(() => {
          if (!document.hidden && ws.readyState === WebSocket.OPEN) ws.send('active');
        }, 20_000);
        void client.invalidateQueries({ refetchType: 'active' });
      });
      ws.addEventListener('message', event => {
        if (socket !== ws || typeof event.data !== 'string') return;
        try {
          const update = JSON.parse(event.data) as { type?: string };
          for (const key of keys[update.type ?? ''] ?? []) {
            void client.invalidateQueries({ queryKey: [key] });
          }
        } catch { /* Reconnection fetches the latest snapshots. */ }
      });
      ws.addEventListener('close', () => {
        if (socket !== ws) return;
        socket = undefined;
        clearInterval(heartbeat);
        if (disposed || document.hidden || !navigator.onLine) return;
        void client.invalidateQueries({ queryKey: ['me'] });
        retry = setTimeout(connect, Math.min(20_000, 500 * 2 ** retries++) + Math.random() * 400);
      });
    }

    function disconnect() {
      clearInterval(heartbeat);
      clearTimeout(retry);
      const ws = socket;
      socket = undefined;
      if (ws?.readyState === WebSocket.OPEN) ws.send('inactive');
      ws?.close();
    }
    function activity() {
      if (document.hidden || !navigator.onLine) disconnect();
      else connect();
    }

    activity();
    addEventListener('online', activity);
    addEventListener('offline', activity);
    document.addEventListener('visibilitychange', activity);
    return () => {
      disposed = true;
      disconnect();
      removeEventListener('online', activity);
      removeEventListener('offline', activity);
      document.removeEventListener('visibilitychange', activity);
    };
  }, [session, client]);
}
