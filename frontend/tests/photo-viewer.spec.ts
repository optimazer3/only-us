import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 390, height: 744 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

async function fixtureImage(page: Page, name: string, width: number, height: number) {
  const png = await page.evaluate(({ width, height }) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const paint = canvas.getContext('2d')!;
    paint.fillStyle = '#d8b49f';
    paint.fillRect(0, 0, width, height);
    paint.fillStyle = '#61775b';
    paint.fillRect(width / 4, height / 4, width / 2, height / 2);
    return canvas.toDataURL('image/png').split(',')[1]!;
  }, { width, height });
  return { name, mimeType: 'image/png', buffer: Buffer.from(png, 'base64') };
}

test('previews retain the image proportions and the viewer zooms without changing photos', async ({ context, page, browserName }, info) => {
  const login = process.env.ONLY_US_MVP_LOGIN;
  const password = process.env.ONLY_US_MVP_PASSWORD;
  if (!login || !password) throw new Error('Use an isolated paired fixture with ONLY_US_MVP_LOGIN and ONLY_US_MVP_PASSWORD.');
  await page.goto('/login');
  await page.getByLabel('Логин').fill(login);
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).tap();
  const nav = page.getByRole('navigation');

  const wide = await fixtureImage(page, 'wide.png', 1600, 800);
  const tall = await fixtureImage(page, 'tall.png', 900, 1800);
  const third = await fixtureImage(page, 'third.png', 320, 320);
  const fourth = await fixtureImage(page, 'fourth.png', 500, 300);
  await nav.getByRole('link', { name: 'История' }).tap();
  await page.getByRole('button', { name: 'Сохранить новый момент' }).tap();
  const editor = page.getByRole('dialog', { name: 'Новый момент' });
  await editor.getByLabel('Название').fill('Четыре кадра');
  const chooser = page.waitForEvent('filechooser');
  await editor.locator('input[type="file"]').tap();
  const picker = await chooser;
  expect(picker.isMultiple()).toBe(true);
  await picker.setFiles([wide, tall, third, fourth]);
  await expect(editor.locator('.photo-choice')).toHaveCount(4);
  const uploadFailure = '**/api/v1/media';
  let attempts = 0;
  await page.route(uploadFailure, async route => {
    if (++attempts === 2) await route.fulfill({ status: 503, json: { message: 'Не удалось сохранить фото. Попробуйте ещё раз.' } });
    else await route.continue();
  });
  let releaseDetails!: () => void;
  const heldDetails = new Promise<void>(resolve => { releaseDetails = resolve; });
  await page.route('**/preview', async route => { await heldDetails; await route.continue(); });
  const save = editor.getByRole('button', { name: 'Сохранить момент' });
  await save.tap();
  await expect(editor.getByRole('alert')).toContainText('Фото 2 (tall.png)', { timeout: 15_000 });
  await save.tap();
  await expect(editor).toHaveCount(0, { timeout: 15_000 });
  expect(attempts).toBe(5);

  const carousel = page.getByRole('group', { name: 'Фотографии: Четыре кадра' });
  const track = carousel.locator('.memory-track');
  await expect.poll(() => track.locator('.memory-thumbnail').evaluateAll(nodes => nodes.map(node => (node as HTMLImageElement).naturalWidth)), {
    timeout: 12_000,
  }).toEqual([400, 200, 400, 400]);
  const firstDot = carousel.getByRole('button', { name: 'Показать фото 1 из 4' });
  const secondDot = carousel.getByRole('button', { name: 'Показать фото 2 из 4' });
  const cover = carousel.getByRole('button', { name: 'Открыть фото 1 из 4: Четыре кадра' });
  const coverImage = cover.locator('.memory-thumbnail');
  await expect.poll(() => coverImage.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]), { timeout: 12_000 }).toEqual([400, 200]);
  await expect(coverImage).toHaveCSS('object-fit', 'contain');
  const carouselHeight = await track.evaluate(element => element.clientHeight);
  await expect(firstDot).toHaveAttribute('aria-current', 'true');
  if (browserName === 'chromium') {
    await track.scrollIntoViewIfNeeded();
    const frame = (await track.boundingBox())!;
    const touch = await context.newCDPSession(page);
    const x = Math.round(frame.x + frame.width * .82);
    const y = Math.round(frame.y + frame.height * .45);
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let step = 1; step <= 8; step++) {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: Math.round(x - step * frame.width * .08), y }],
      });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await touch.detach();
  } else {
    await secondDot.tap();
  }
  await expect(secondDot).toHaveAttribute('aria-current', 'true');
  await expect.poll(() => track.evaluate(element => Math.abs(element.scrollLeft - element.clientWidth))).toBeLessThan(2);
  expect(await track.evaluate(element => element.clientHeight)).toBe(carouselHeight);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const secondCover = carousel.getByRole('button', { name: 'Открыть фото 2 из 4: Четыре кадра' });
  await expect(secondCover).toBeInViewport({ ratio: .95 });
  const secondPreview = secondCover.locator('.memory-thumbnail');
  await expect.poll(() => secondPreview.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]), { timeout: 12_000 }).toEqual([200, 400]);
  await expect(secondPreview).toHaveCSS('object-fit', 'contain');
  const fullPreview = secondCover.locator('.memory-detail-preview');
  const original = (await fullPreview.evaluate((image: HTMLImageElement) => image.src)).replace(/\/preview$/, '');
  let releaseOriginal!: () => void;
  const pendingOriginal = new Promise<void>(resolve => { releaseOriginal = resolve; });
  await page.route(original, async route => { await pendingOriginal; await route.continue(); });
  const gallery = page.getByRole('dialog', { name: 'Четыре кадра' });
  try {
    await secondCover.tap();
    const fallback = gallery.locator('.gallery-preview');
    await expect(fallback).toBeVisible();
    await expect.poll(() => fallback.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(200);
    await expect(fallback).toHaveAttribute('src', (await secondPreview.getAttribute('src'))!);
    await expect(gallery.getByRole('button', { name: 'Приблизить фото' })).toBeDisabled();
  } finally { releaseOriginal(); releaseDetails(); }
  await expect(gallery.getByRole('img', { name: 'Фотография 2' })).toBeVisible();
  await gallery.getByRole('button', { name: 'Закрыть' }).tap();
  await expect(gallery).toHaveCount(0);
  await expect(fullPreview).toBeVisible();
  await expect.poll(() => fullPreview.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight])).toEqual([640, 1280]);
  await expect(secondDot).toHaveAttribute('aria-current', 'true');
  await firstDot.tap();
  await expect.poll(() => track.evaluate(element => element.scrollLeft)).toBeLessThan(2);
  await page.screenshot({ path: info.outputPath('photo-preview.png') });
  await cover.tap();

  const viewport = gallery.locator('.photo-viewport');
  const image = gallery.getByRole('img', { name: 'Фотография 1' });
  const scale = () => image.evaluate(node => new DOMMatrixReadOnly(getComputedStyle(node).transform).a);
  const zoomIn = gallery.getByRole('button', { name: 'Приблизить фото' });
  const zoomOut = gallery.getByRole('button', { name: 'Отдалить фото' });
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1600);
  await expect(zoomOut).toBeDisabled();
  await zoomIn.tap();
  await expect.poll(scale).toBe(1.5);

  const frame = (await viewport.boundingBox())!;
  const x = Math.round(frame.x + frame.width / 2);
  const y = Math.round(frame.y + frame.height / 2);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 65, y, { steps: 4 });
  await page.mouse.up();
  await expect(image).toBeVisible();
  expect(await image.evaluate(node => new DOMMatrixReadOnly(getComputedStyle(node).transform).e)).toBeGreaterThan(30);
  await zoomOut.tap();
  await expect.poll(scale).toBe(1);

  if (browserName === 'chromium') {
    const touch = await context.newCDPSession(page);
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchStart', touchPoints: [{ x: x - 35, y, id: 1 }, { x: x + 35, y, id: 2 }],
    });
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove', touchPoints: [{ x: x - 78, y, id: 1 }, { x: x + 78, y, id: 2 }],
    });
    await expect.poll(scale).toBeGreaterThan(1.8);
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove', touchPoints: [{ x: x - 48, y, id: 1 }, { x: x + 48, y, id: 2 }],
    });
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await touch.detach();
    await expect.poll(scale).toBeLessThan(1.6);
    await expect(image).toBeVisible();
  }

  await gallery.getByRole('button', { name: 'Следующая фотография' }).tap();
  const next = gallery.getByRole('img', { name: 'Фотография 2' });
  await expect.poll(() => next.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([900, 1800]);
  await expect(zoomOut).toBeDisabled();
  await gallery.getByRole('button', { name: 'Закрыть' }).tap();

  await nav.getByRole('link', { name: 'Профиль' }).tap();
  await page.getByLabel('Фотография профиля').setInputFiles(tall);
  const avatar = page.getByRole('button', { name: 'Открыть своё фото' });
  const avatarImage = avatar.locator('img');
  await expect.poll(() => avatarImage.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight])).toEqual([160, 320]);
  await expect(avatarImage).toHaveCSS('object-fit', 'contain');
  await avatar.tap();
  const profile = page.getByRole('dialog');
  await profile.getByRole('button', { name: 'Приблизить фото' }).tap();
  await expect(profile.getByRole('button', { name: 'Отдалить фото' })).toBeEnabled();
});
