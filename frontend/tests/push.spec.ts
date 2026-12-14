import { expect, test } from '@playwright/test';

test('push displays the approved text and preserves its destination', async ({ browserName, context, page, baseURL }) => {
  test.skip(browserName !== 'chromium', 'Playwright service worker evaluation requires Chromium.');
  if (!baseURL) throw new Error('Use a running production build with ONLY_US_TEST_ORIGIN.');
  const origin = new URL(baseURL).origin;
  await context.grantPermissions(['notifications'], { origin });
  await page.goto('/login');
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

  const worker = context.serviceWorkers().find(serviceWorker => serviceWorker.url() === origin + '/sw.js');
  if (!worker) throw new Error('The active Only Us service worker is missing.');

  const events = [
    { kind: 'hug', route: '/together', body: 'Лови объятие от своего человека.' },
    { kind: 'miss', route: '/together', body: 'Твой человек скучает по тебе.' },
    { kind: 'touch_wait', route: '/together', body: 'Твой человек протягивает руку. Ответишь?' },
    { kind: 'touch_match', route: '/together', body: 'Ваши руки встретились.' },
    { kind: 'letter', route: '/together?letter=fixture', body: 'Для тебя оставили письмо.' },
    { kind: 'memory', route: '/history?memory=fixture#linked-memory', body: 'В вашем фотодневнике новый момент.' },
    { kind: 'chat', route: '/chat', body: 'Партнёр написал тебе в чате.' },
    { kind: 'question', route: '/together#question', body: 'Вы оба ответили. Теперь можно прочитать ответы друг друга.' },
    { kind: 'ritual', route: '/together#ritual', body: 'Выборы сделаны. Посмотри, совпали ли они.' },
    { kind: 'meeting', route: '/plans', lead_minutes: 1440, body: 'Уже завтра ваша встреча.' },
    { kind: 'meeting', route: '/plans', lead_minutes: 15, body: 'Скоро увидитесь. До встречи 15 минут.' },
    { kind: 'meeting', route: '/plans', lead_minutes: 30, body: 'Скоро увидитесь. До встречи 30 минут.' },
    { kind: 'meeting', route: '/plans', lead_minutes: 60, body: 'Скоро увидитесь. До встречи час.' },
    { kind: 'meeting', route: '/plans', lead_minutes: 120, body: 'Скоро увидитесь. До встречи два часа.' },
    { route: '/together', body: 'Новое событие в вашем пространстве' },
  ];
  try {
    for (const [index, { body, ...event }] of events.entries()) {
      const id = 'fixture-' + index;
      const shown = await worker.evaluate(async data => {
        const { registration, PushEvent } = self as unknown as {
          registration: ServiceWorkerRegistration;
          PushEvent: new (type: string, init: { data: string }) => Event;
        };
        const showNotification = registration.showNotification;
        const calls: { title: string; body?: string; tag?: string; route?: string }[] = [];
        registration.showNotification = (title, options) => {
          calls.push({ title, body: options?.body, tag: options?.tag, route: options?.data?.route });
          return showNotification.call(registration, title, options);
        };
        const push = new PushEvent('push', { data });
        let completion: Promise<unknown> | undefined;
        // A synthetic event does not extend the worker's lifetime on its own.
        Object.defineProperty(push, 'waitUntil', { value: (promise: Promise<unknown>) => { completion = promise; } });
        try {
          self.dispatchEvent(push);
          if (!completion) throw new Error('The worker did not handle the push.');
          await completion;
          return calls;
        } finally {
          registration.showNotification = showNotification;
        }
      }, JSON.stringify({ ...event, id }));
      expect(shown).toEqual([{ title: 'Only Us', body, tag: 'only-us-' + id, route: event.route }]);
    }
  } finally {
    await page.evaluate(async () => {
      const worker = await navigator.serviceWorker.ready;
      for (const notification of await worker.getNotifications()) {
        if (notification.tag.startsWith('only-us-fixture-')) notification.close();
      }
    });
  }
});
