import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 360, height: 700 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

async function login(page: Page, name: string) {
  const password = process.env.ONLY_US_MVP_PASSWORD;
  if (!password) throw new Error('Use an isolated paired fixture.');
  await page.goto('/chat');
  await page.getByLabel('Логин').fill(name);
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button', { name: 'Войти' }).tap();
  await expect(page.getByRole('heading', { name: 'Чат', exact: true })).toBeVisible();
}

test('paired messages arrive live and photo and video attachments stay private', async ({ page, browser, browserName, request }) => {
  const sample = process.env.ONLY_US_CHAT_VIDEO;
  if (!sample) throw new Error('Set ONLY_US_CHAT_VIDEO to a small MP4 test clip.');
  const partnerContext = await browser.newContext({ viewport: { width: 390, height: 720 }, isMobile: true, hasTouch: true });
  try {
    const partner = await partnerContext.newPage();
    await login(page, 'mvp-first');
    await login(partner, 'mvp-second');
    const composer = page.getByRole('textbox', { name: 'Сообщение' });
    const submit = page.getByRole('button', { name: 'Отправить сообщение' });
    await composer.fill('Ты на связи?');
    await submit.tap();
    await expect(partner.getByText('Ты на связи?')).toBeVisible();
    await partner.getByRole('textbox', { name: 'Сообщение' }).fill('Да, я здесь.');
    await partner.getByRole('button', { name: 'Отправить сообщение' }).tap();
    await expect(page.getByText('Да, я здесь.')).toBeInViewport();

    const picture = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 40;
      const paint = canvas.getContext('2d')!;
      paint.fillStyle = '#9baf7c';
      paint.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png').split(',')[1]!;
    });
    const picker = page.getByLabel('Выбрать фото или видео');
    await picker.setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
    await expect(page.getByText('photo.png')).toBeVisible();
    await submit.tap();
    const openPhoto = partner.getByRole('button', { name: 'Открыть фото' });
    await expect(openPhoto.locator('img')).toHaveJSProperty('naturalWidth', 64);
    await openPhoto.tap();
    await expect(partner.getByRole('dialog')).toBeVisible();
    const frame = await partner.locator('.photo-viewport').boundingBox();
    expect(frame?.x).toBe(0);
    expect(frame?.width).toBe(390);
    await partner.getByRole('button', { name: 'Закрыть' }).tap();

    await picker.setInputFiles(sample);
    await submit.tap();
    const video = partner.locator('video');
    await expect(video).toBeVisible();
    const url = await video.getAttribute('src');
    expect(url).toBeTruthy();
    expect((await request.get(url!)).status()).toBe(401);
    const range = await partner.request.get(url!, { headers: { Range: 'bytes=8-23' } });
    expect(range.status()).toBe(206);
    expect(range.headers()['content-range']).toMatch(/^bytes 8-23\//);
    expect((await range.body()).length).toBe(16);
    const head = await partner.request.head(url!);
    expect(head.status()).toBe(200);
    expect(head.headers()['content-type']).toBe('video/mp4');
    if (browserName === 'chromium') {
      await video.evaluate((clip: HTMLVideoElement) => { clip.muted = true; return clip.play(); });
      await expect.poll(() => video.evaluate((clip: HTMLVideoElement) => clip.currentTime)).toBeGreaterThan(0);
    }

    await partner.reload();
    await expect(partner.locator('video')).toHaveAttribute('src', url!);
    await expect(partner.getByText('Ты на связи?')).toBeVisible();
    await expect(partner.getByRole('textbox', { name: 'Сообщение' })).toBeInViewport();

    const incoming = partner.getByRole('article', { name: /Сообщение от/ }).filter({ hasText: 'Ты на связи?' });
    await incoming.getByRole('button', { name: 'Выбрать реакцию' }).tap();
    await partner.getByRole('button', { name: 'Сердце', exact: true }).tap();
    await expect(page.getByRole('article', { name: 'Ваше сообщение' }).filter({ hasText: 'Ты на связи?' })).toContainText('❤️');
    if (browserName === 'chromium') {
      await incoming.scrollIntoViewIfNeeded();
      const box = (await incoming.boundingBox())!;
      const cdp = await partner.context().newCDPSession(partner);
      try {
        const x = Math.round(box.x + 14);
        const y = Math.round(box.y + 13);
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 72, y }] });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } finally { await cdp.detach(); }
    } else await incoming.getByRole('button', { name: 'Ответить', exact: true }).tap();
    await expect(partner.locator('.chat-reply-draft')).toContainText('Ты на связи?');
    await partner.getByRole('textbox', { name: 'Сообщение' }).fill('Отвечаю на сообщение');
    const [replyResponse] = await Promise.all([
      partner.waitForResponse(item => item.url().endsWith('/chat/messages') && item.request().method() === 'POST', { timeout: 8000 }),
      partner.getByRole('button', { name: 'Отправить сообщение' }).tap(),
    ]);
    expect(replyResponse.ok()).toBe(true);
    await expect(page.getByRole('article', { name: /Сообщение от/ }).filter({ hasText: 'Отвечаю на сообщение' }).locator('.chat-quote'))
      .toContainText('Ты на связи?');

    const me = await (await page.request.get('/api/v1/me')).json();
    const headers = { Origin: new URL(page.url()).origin, 'X-CSRF-Token': me.csrf_token };
    for (let index = 1; index <= 31; index++) {
      const saved = await page.request.post('/api/v1/chat/messages', {
        headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() },
        data: { body: `Проверка прокрутки ${index}` },
      });
      expect(saved.ok()).toBe(true);
    }
    await expect(partner.getByText('Проверка прокрутки 31', { exact: true })).toBeInViewport();
    const region = partner.getByRole('region', { name: 'Переписка' });
    await region.evaluate(element => { element.scrollTop = 0; });
    const firstVisible = partner.getByText('Проверка прокрутки 2', { exact: true });
    await expect(firstVisible).toBeInViewport();
    await partner.getByRole('textbox', { name: 'Сообщение' }).blur();
    const before = (await firstVisible.boundingBox())!.y;
    await partner.getByRole('button', { name: 'Предыдущие сообщения' }).tap();
    await expect(partner.getByText('Проверка прокрутки 1', { exact: true })).toBeAttached();
    await expect.poll(async () => Math.abs((await firstVisible.boundingBox())!.y - before)).toBeLessThan(3);

    await composer.fill('Когда будешь свободен?');
    await submit.tap();
    await expect(partner.getByRole('button', { name: 'К новым сообщениям' })).toBeInViewport();
    await expect.poll(async () => Math.abs((await firstVisible.boundingBox())!.y - before)).toBeLessThan(3);
    await partner.getByRole('button', { name: 'К новым сообщениям' }).tap();
    await expect(partner.getByText('Когда будешь свободен?')).toBeInViewport();
  } finally {
    await partnerContext.close();
  }
});

test('glass indicator stretches under a drag and switches only on release', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 650 });
  await login(page, 'mvp-first');
  const indicator = page.locator('.nav-indicator');
  const nav = page.getByRole('navigation');
  const chat = nav.getByRole('link', { name: 'Чат', exact: true });
  const profile = nav.getByRole('link', { name: 'Профиль' });
  const from = (await chat.boundingBox())!;
  const to = (await profile.boundingBox())!;
  const widths = await nav.getByRole('link').evaluateAll(links => links.map(link => link.getBoundingClientRect().width));
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(1);
  const width = (await indicator.boundingBox())!.width;
  const y = Math.round(from.y + from.height / 2);
  const start = Math.round(from.x + from.width / 2);
  const end = Math.round(to.x + to.width / 2);

  if (browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: start, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: end, y }] });
      await expect(nav).toHaveAttribute('data-dragging', '');
      expect((await indicator.boundingBox())!.width).toBeGreaterThan(width + 8);
      await expect(page).toHaveURL(/\/chat$/);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } finally {
      await cdp.detach();
    }
  } else {
    await page.mouse.move(start, y);
    await page.mouse.down();
    await page.mouse.move(end, y, { steps: 10 });
    await expect(nav).toHaveAttribute('data-dragging', '');
    expect((await indicator.boundingBox())!.width).toBeGreaterThan(width + 8);
    await expect(page).toHaveURL(/\/chat$/);
    await page.mouse.up();
  }
  await expect(profile).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/\/profile$/);
  await chat.tap();
  await expect(page).toHaveURL(/\/chat$/);
});

test('composer sits directly above the visible keyboard edge', async ({ page }) => {
  await login(page, 'mvp-first');
  await page.getByRole('textbox', { name: 'Сообщение' }).focus();
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, { height: { value: 390 }, offsetTop: { value: 35 } });
    viewport.dispatchEvent(new Event('resize'));
  });
  await expect(page.locator('.tab-layout')).toHaveAttribute('data-chat-keyboard', '');
  const composer = (await page.locator('.chat-composer').boundingBox())!;
  expect(Math.abs(composer.y + composer.height - 419)).toBeLessThan(2);
  await expect(page.getByRole('navigation')).toBeHidden();
});
