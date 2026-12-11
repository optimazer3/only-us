import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 390, height: 744 }, isMobile: true, hasTouch: true });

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
  await nav.getByRole('link', { name: 'История' }).tap();
  await page.getByRole('button', { name: 'Сохранить новый момент' }).tap();
  const editor = page.getByRole('dialog', { name: 'Новый момент' });
  await editor.getByLabel('Название').fill('Два кадра');
  await editor.getByLabel('Фотографии').setInputFiles([wide, tall]);
  await editor.getByRole('button', { name: 'Сохранить момент' }).tap();
  await expect(editor).toHaveCount(0);

  const cover = page.getByRole('button', { name: 'Открыть фотографии: Два кадра' });
  const coverImage = cover.locator('img');
  await expect.poll(() => coverImage.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight])).toEqual([1280, 640]);
  const box = await coverImage.boundingBox();
  expect(box!.width / box!.height).toBeCloseTo(2, 1);
  await page.screenshot({ path: info.outputPath('photo-preview.png') });
  await cover.tap();

  const gallery = page.getByRole('dialog', { name: 'Два кадра' });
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
