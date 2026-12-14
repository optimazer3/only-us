import { expect, test, type Page } from '@playwright/test';

async function login(page: Page, name: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Логин').fill(name);
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page.getByRole('navigation')).toBeVisible();
}

test('two browsers synchronize plans, photos and emotional states', async ({ browser, page, baseURL }, info) => {
  await page.addInitScript(() => {
    let vibrations = 0;
    Object.defineProperty(navigator, 'vibrate', {
      value: () => {
        document.documentElement.dataset.signalVibrations = String(++vibrations);
        return true;
      },
    });
  });
  const account = process.env.ONLY_US_MVP_LOGIN;
  const password = process.env.ONLY_US_MVP_PASSWORD;
  if (!account || !password || !baseURL) throw new Error('Use an isolated MVP fixture with ONLY_US_MVP_LOGIN and ONLY_US_MVP_PASSWORD.');
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, account, password);
  await page.getByRole('navigation').getByRole('link', { name: 'Профиль' }).click();
  await page.getByRole('button', { name: 'Тёмная' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const partnerContext = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const partner = await partnerContext.newPage();
    await login(partner, 'mvp-second', password);
    await expect.poll(async () => (await page.request.get('/api/v1/presence')).json()).toMatchObject({ online: true });
    const firstNav = page.getByRole('navigation');
    const otherNav = partner.getByRole('navigation');
    await firstNav.getByRole('link', { name: 'Планы' }).click();
    await page.getByRole('button', { name: 'Добавить событие' }).click();
    await page.getByLabel('Название').fill('Наша встреча');
    const current = new Date();
    current.setMinutes(current.getMinutes() + 70 - current.getTimezoneOffset());
    await page.getByLabel('Начало').fill(current.toISOString().slice(0, 16));
    await page.getByLabel('Место').fill('В парке');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('button', { name: 'Добавить желание' }).click();
    await page.getByLabel('О чём мечтаете').fill('Погулять под дождём');
    await page.getByLabel('Категория').fill('На улице');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await otherNav.getByRole('link', { name: 'Планы' }).click();
    const wish = partner.getByRole('checkbox', { name: 'Погулять под дождём' });
    await wish.click();
    await expect(wish).toBeChecked();
    await expect(page.getByText('Исполнено 1 из 1')).toBeVisible();
    await page.getByRole('link', { name: 'Записать в историю' }).click();
    await expect(page.getByLabel('Название')).toHaveValue('Погулять под дождём');
    await page.getByLabel('Воспоминание').fill('Мокрые дорожки после дождя.');
    // Generate a genuine PNG with the browser's image encoder.
    const picture = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 120; canvas.height = 80;
      const paint = canvas.getContext('2d')!;
      paint.fillStyle = '#7b8e73';
      paint.fillRect(0, 0, 120, 80);
      return canvas.toDataURL('image/png').split(',')[1]!;
    });
    await page.getByLabel('Фотографии').setInputFiles({ name: 'moment.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
    await page.getByRole('button', { name: 'Сохранить момент' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await partner.getByRole('button', { name: /^Уведомления/ }).click();
    await partner.getByRole('link', { name: /Новый момент в фотодневнике/ }).click();
    await expect(partner).toHaveURL(/\/history\?memory=.+#linked-memory$/);
    await partner.getByRole('button', { name: /Открыть фотографии/ }).click();
    await expect(partner.getByRole('img', { name: 'Фотография 1' })).toBeVisible();
    await partner.getByRole('button', { name: 'Закрыть' }).click();

    const journalCard = (viewer: Page) => viewer.locator('article').filter({ hasText: 'Погулять под дождём' });
    const pick = (viewer: Page) => journalCard(viewer).getByRole('button', { name: 'Выбрать реакцию' });
    const heart = (viewer: Page) => journalCard(viewer).getByRole('group', { name: 'Реакции', exact: true })
      .getByRole('button', { name: 'Сердце' });
    await pick(partner).click();
    await journalCard(partner).getByRole('group', { name: 'Выбор реакции' }).getByRole('button', { name: 'Сердце' }).click();
    await expect(heart(page)).toHaveAttribute('aria-pressed', 'false');
    await heart(page).click();
    await expect(heart(partner)).toHaveText(/2/);
    await heart(page).click();
    await expect(heart(page)).toHaveAttribute('aria-pressed', 'false');
    await expect(heart(partner)).toHaveText('❤️');
    await journalCard(page).getByRole('button', { name: 'Комментарии' }).click();
    await journalCard(partner).getByRole('button', { name: 'Комментарии' }).click();
    const discussion = page.getByRole('dialog', { name: 'Комментарии' });
    const otherDiscussion = partner.getByRole('dialog', { name: 'Комментарии' });
    await discussion.getByLabel('Комментарий', { exact: true }).fill('Какой хороший день.');
    await discussion.getByRole('button', { name: 'Отправить комментарий' }).click();
    await expect(otherDiscussion.getByText('Какой хороший день.')).toBeVisible();
    await expect(otherDiscussion.getByRole('button', { name: 'Удалить комментарий' })).toHaveCount(0);
    await discussion.getByRole('button', { name: 'Закрыть' }).click();
    await otherDiscussion.getByRole('button', { name: 'Закрыть' }).click();

    await firstNav.getByRole('link', { name: 'Вместе' }).click();
    await otherNav.getByRole('link', { name: 'Вместе' }).click();
    const card = page.locator('.together-live');
    await expect(card).toHaveAttribute('data-wave-state', 'idle');
    await expect(page.locator('.tab-content')).toHaveCSS('opacity', '1');
    await card.scrollIntoViewIfNeeded();
    const geometry = () => card.evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height, scroll: node.closest('.tab-scroll')?.scrollTop };
    });
    const idle = await geometry();
    await partner.getByRole('button', { name: 'Коснуться' }).click();
    await expect(card).toHaveAttribute('data-wave-state', 'waiting');
    await expect(card.locator('.touch-stage')).toHaveAttribute('data-side', 'right');
    expect(await geometry()).toEqual(idle);
    await page.getByRole('button', { name: 'Ответить', exact: true }).click();
    await expect(card).toHaveAttribute('data-wave-state', 'cooldown');
    await expect(partner.locator('.together-live')).toHaveAttribute('data-wave-state', 'cooldown');
    await expect(card.locator('.touch-celebration')).toBeAttached();
    await expect(partner.locator('.touch-celebration')).toBeAttached();
    expect(await geometry()).toEqual(idle);
    await expect(card.locator('time')).toHaveText(/^0[56]:\d{2}:\d{2}$/);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(card.locator('.contact-light')).toHaveCSS('animation-name', 'none');
    await expect(card.locator('.touch-celebration')).toBeHidden();
    await card.screenshot({ path: info.outputPath('touch-390.png') });

    await page.getByRole('button', { name: 'Обнять' }).click();
    await expect(page.getByText('Объятие отправлено')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-signal-vibrations', '1');
    await partner.getByRole('button', { name: /^Уведомления/ }).click();
    await expect(partner.getByRole('dialog').getByText('Объятие')).toBeVisible();
    await partner.getByRole('button', { name: 'Закрыть' }).click();
    await page.getByRole('button', { name: 'Ответить на вопрос' }).click();
    await page.getByLabel('Ответ', { exact: true }).fill('Скрытый текст первого');
    await page.getByRole('button', { name: 'Сохранить ответ' }).click();
    await expect(partner.getByText('Скрытый текст первого')).toHaveCount(0);
    await partner.getByRole('button', { name: 'Ответить на вопрос' }).click();
    await partner.getByLabel('Ответ', { exact: true }).fill('Текст второго');
    await partner.getByRole('button', { name: 'Сохранить ответ' }).click();
    await expect(page.getByText('Текст второго')).toBeVisible();
    await page.getByRole('button', { name: 'Написать' }).click();
    await page.getByLabel('Твоё письмо').fill('Письмо из двух браузеров.');
    await page.getByRole('button', { name: 'Запечатать и отправить' }).click();
    await partner.getByRole('button', { name: /Запечатанное послание/ }).click();
    await expect(partner.getByText('Письмо из двух браузеров.')).toHaveCount(0);
    await partner.getByRole('button', { name: 'Открыть послание' }).click();
    await expect(partner.locator('.letter-envelope[data-opening=true]')).toBeVisible();
    await expect(partner.getByText('Письмо из двух браузеров.')).toHaveCount(0);
    await expect(partner.getByText('Письмо из двух браузеров.')).toBeVisible();
    await partner.getByRole('button', { name: 'Закрыть' }).click();
    await page.getByRole('button', { name: 'Поделиться настроением' }).click();
    await page.getByLabel('Заметка').fill('Солнечное настроение');
    await page.getByRole('button', { name: 'Поделиться', exact: true }).click();
    const partnerMood = partner.locator('#mood .answer').filter({ hasText: 'Солнечное настроение' });
    await expect(partnerMood.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/);
    await expect(partnerMood.locator('time')).toContainText(/\d{2}:\d{2}/);

    for (const width of [320, 375, 390, 430, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const tab of ['Главная', 'История', 'Вместе', 'Планы', 'Профиль']) {
        await firstNav.getByRole('link', { name: tab }).click();
        await expect(firstNav.getByRole('link', { name: tab })).toHaveAttribute('aria-current', 'page');
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        if (width === 390) {
          await expect(page.locator('.tab-content')).toHaveCSS('opacity', '1');
          await page.locator('.tab-scroll').evaluate(scroll => { scroll.scrollTop = 0; });
          await page.screenshot({ path: info.outputPath('mvp-' + tab + '.png') });
        }
      }
    }
    await page.getByRole('button', { name: 'Светлая' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.setViewportSize({ width: 390, height: 844 });
    await firstNav.getByRole('link', { name: 'Главная' }).click();
    await expect(page.locator('.tab-content')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: info.outputPath('mvp-light.png') });

    const samples = [];
    for (let index = 0; index < 60; index++) {
      const start = performance.now();
      expect((await page.request.get('/api/v1/home')).ok()).toBe(true);
      samples.push(performance.now() - start);
    }
    samples.sort((left, right) => left - right);
    await info.attach('home-local-timing', {
      contentType: 'application/json',
      body: JSON.stringify({ samples: samples.length, p50_ms: samples[29], p95_ms: samples[56] }),
    });
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    const cachedPaths = await page.evaluate(async () => {
      const cachesFound = await caches.keys();
      return (await Promise.all(cachesFound.map(async key => (await (await caches.open(key)).keys())
        .map(request => new URL(request.url).pathname)))).flat();
    });
    expect(cachedPaths).toContain('/');
    expect(cachedPaths.every(path => path === '/' || path.startsWith('/assets/'))).toBe(true);
    const manifest = await page.request.get('/manifest.webmanifest');
    expect((await manifest.json()).display).toBe('standalone');
    await page.evaluate(() => {
      navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
        data: { type: 'notification-link', target: '/together#question' },
      }));
    });
    const newEvent = page.locator('.network-status').filter({ hasText: 'Новое событие' });
    await expect(newEvent).toBeVisible();
    await firstNav.getByRole('link', { name: 'Планы' }).click();
    await expect(newEvent).toBeVisible();
    await newEvent.getByRole('button', { name: 'Закрыть' }).click();
    await firstNav.getByRole('link', { name: 'Главная' }).click();
    await page.context().setOffline(true);
    await expect(page.getByText('Нет связи. Отправка станет доступна после подключения.')).toBeVisible();
    await page.locator('.signal-actions').getByRole('button', { name: /Скучаю/ }).click();
    await expect(page.getByText('Не удалось подключиться. Попробуйте ещё раз.')).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-signal-vibrations', '1');
    await page.context().setOffline(false);
  } finally { await partnerContext.close(); }
});
