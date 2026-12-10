import { expect, test } from '@playwright/test';

test('two accounts, private routes, themes and mobile layout', async ({ page, browser, baseURL }, info) => {
  const login = process.env.ONLY_US_TEST_LOGIN;
  const password = process.env.ONLY_US_TEST_PASSWORD;
  if (!login || !password) throw new Error('Use an isolated test database and set ONLY_US_TEST_LOGIN and ONLY_US_TEST_PASSWORD.');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/profile');
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Логин').fill(login);
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button', { name: 'Войти' }).click();
  await expect(page).toHaveURL(/\/profile$/);

  await page.getByRole('button', { name: 'Тёмная' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('link', { name: 'Настройки пары' }).click();
  await page.getByLabel('Название').fill('Наша история');
  await page.getByLabel('Дата начала отношений').fill('2024-11-22');
  await page.getByLabel('Часовой пояс пары').selectOption('Europe/Samara');
  await page.getByRole('button', { name: 'Сохранить настройки' }).click();
  await expect(page.getByRole('status')).toHaveText('Настройки сохранены.');
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Создать приглашение' }).click();
  const linkField = page.getByLabel('Ссылка-приглашение');
    await expect(linkField).toBeVisible();
  const link = await linkField.inputValue();

  const second = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  try {
    const partner = await second.newPage();
    await partner.goto(link);
    await partner.getByLabel('Имя').fill('Александра-Елизавета Константинопольская');
    await partner.getByLabel('Логин').fill('second-foundation');
    await partner.getByLabel('Пароль').fill(password + '-second');
    await partner.getByRole('checkbox').check();
    await partner.getByRole('button', { name: 'Присоединиться' }).click();
    await expect(partner).toHaveURL(/\/$/);
    await expect(partner.locator('.number')).toHaveText(/^\d+$/);
    const me = await second.request.get('/api/v1/me');
    expect((await me.json()).slot).toBe(2);
    const first = await page.request.get('/api/v1/me');
    expect((await first.json()).slot).toBe(1);

    await page.goto('/');
    await expect(page.locator('.presence-strip')).toContainText('Александра-Елизавета Константинопольская');
    const nav = page.getByRole('navigation');
    for (const width of [320, 375, 390, 430, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      for (const tab of ['Главная', 'История', 'Вместе', 'Планы', 'Профиль']) {
        await nav.getByRole('link', { name: tab }).click();
        await expect(nav.getByRole('link', { name: tab })).toHaveAttribute('aria-current', 'page');
        const dimensions = await page.evaluate(() => ({
          viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth,
        }));
        expect(dimensions.content).toBe(dimensions.viewport);
        for (const destination of await nav.getByRole('link').all()) {
          expect((await destination.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        }
        if (width === 390) {
          await expect(page.locator('.tab-content')).toHaveCSS('opacity', '1');
          await page.screenshot({ path: info.outputPath('only-us-dark-' + tab + '.png'), animations: 'disabled' });
        }
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Светлая' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.reload();
    await expect(page.getByRole('button', { name: 'Светлая' })).toHaveAttribute('aria-pressed', 'true');
    await nav.getByRole('link', { name: 'Главная' }).click();
    await expect(page.locator('.number')).toHaveText(/^\d+$/);
    await expect(page.locator('.tab-content')).toHaveCSS('opacity', '1');
    await page.screenshot({ path: info.outputPath('only-us-light-home.png'), animations: 'disabled' });
    await expect(page.locator('.orbit-stage')).toHaveCSS('animation-name', 'ambientOrbit');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.locator('.orbit-stage')).toHaveCSS('animation-name', 'none');

    const samples: number[] = [];
    for (let index = 0; index < 60; index += 1) {
      const start = performance.now();
      expect((await page.request.get('/api/v1/couple')).ok()).toBe(true);
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    await info.attach('couple-request-timing', {
      contentType: 'application/json',
      body: JSON.stringify({ samples: samples.length, p50_ms: samples[29], p95_ms: samples[56] }),
    });

    await nav.getByRole('link', { name: 'Профиль' }).click();
    await page.getByRole('button', { name: 'Выйти' }).click();
    await expect(page).toHaveURL(/\/login$/);
    expect((await page.request.get('/api/v1/me')).status()).toBe(401);
    expect((await second.request.get('/api/v1/me')).status()).toBe(200);
  } finally {
    await second.close();
  }
});
