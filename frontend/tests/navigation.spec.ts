import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 390, height: 700 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

test('mobile tabs respond during scrolling and sheets respect motion preferences', async ({ page }) => {
  const login = process.env.ONLY_US_MVP_LOGIN;
  const password = process.env.ONLY_US_MVP_PASSWORD;
  if (!login || !password) throw new Error('Use an isolated paired fixture and set ONLY_US_MVP_LOGIN and ONLY_US_MVP_PASSWORD.');

  await page.goto('/');
  await page.getByLabel('Логин').fill(login);
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button', { name: 'Войти' }).tap();
  await expect(page.getByRole('heading', { name: /Хорошо, что/ })).toBeVisible();

  const nav = page.getByRole('navigation');
  const scrolling = page.locator('.tab-scroll');
  const outgoingScroll = await scrolling.elementHandle();
  expect(await nav.evaluate(element => innerHeight - element.getBoundingClientRect().bottom)).toBeGreaterThan(0);
  await scrolling.evaluate(async scroll => {
    const destination = document.querySelector('.nav a[href="/together"]')!;
    const end = scroll.scrollHeight - scroll.clientHeight;
    destination.addEventListener('pointerdown', () => {
      destination.setAttribute('data-scroll-in-flight', String(scroll.scrollTop > 0 && scroll.scrollTop < end));
    }, { once: true });
    const started = new Promise<void>(resolve => scroll.addEventListener('scroll', () => resolve(), { once: true }));
    scroll.scrollTo({ top: end, behavior: 'smooth' });
    await started;
  });
  const together = nav.getByRole('link', { name: 'Вместе' });
  await together.tap();
  await expect(together).toHaveAttribute('data-scroll-in-flight', 'true');
  await expect(together).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/\/together$/);
  await expect(page.locator('.together-live')).toBeVisible();
  expect(await outgoingScroll.evaluate(element => element.isConnected)).toBe(false);
  const incomingOffsets = await scrolling.evaluate(async scroll => {
    const offsets: number[] = [];
    for (let frame = 0; frame < 12; frame++) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      offsets.push(scroll.scrollTop);
    }
    return offsets;
  });
  expect(incomingOffsets).toEqual(Array(12).fill(0));
  await outgoingScroll.dispose();

  await nav.getByRole('link', { name: 'Главная' }).tap();
  await expect(page.getByRole('heading', { name: /Хорошо, что/ })).toBeVisible();
  await scrolling.evaluate(scroll => { scroll.scrollTop = 200; });
  await expect.poll(() => scrolling.evaluate(scroll => scroll.scrollTop)).toBe(200);
  let releaseEvents!: () => void;
  const delayedEvents = new Promise<void>(resolve => { releaseEvents = resolve; });
  let interceptedEvents = false;
  await page.route(/\/api\/v1\/events\?/, async route => {
    interceptedEvents = true;
    await delayedEvents;
    await route.continue();
  });
  const plans = nav.getByRole('link', { name: 'Планы' });
  try {
    await plans.tap();
    await expect(page).toHaveURL(/\/plans$/);
    await expect(plans).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: 'Впереди — мы.' })).toBeVisible();
    await expect.poll(() => interceptedEvents).toBe(true);
  } finally {
    releaseEvents();
  }
  await page.goBack();
  await expect.poll(() => scrolling.evaluate(scroll => scroll.scrollTop)).toBe(200);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  await page.goto('/together#question');
  await expect(page.locator('#question')).toBeInViewport();

  await nav.getByRole('link', { name: 'Профиль' }).tap();
  const settings = page.getByRole('button', { name: 'Настройки уведомлений' });
  await settings.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Уведомления' });
  await dialog.getByLabel('Второе напоминание о встрече').selectOption('30');
  await expect(dialog.getByText('Тихие часы')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).tap();
  await expect(dialog.getByRole('status')).toHaveText('Настройки сохранены.');
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[data-closing]')).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(settings).toBeFocused();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await settings.tap();
  await expect(dialog).toHaveCSS('animation-name', 'none');
  await expect(dialog.getByLabel('Второе напоминание о встрече')).toHaveValue('30');
  await dialog.getByRole('button', { name: 'Закрыть' }).tap();
  await expect(dialog).toHaveCount(0);
});
