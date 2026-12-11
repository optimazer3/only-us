import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 390, height: 700 }, isMobile: true, hasTouch: true });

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
  await scrolling.evaluate(async scroll => {
    const history = document.querySelector('.nav a[href="/history"]')!;
    const end = scroll.scrollHeight - scroll.clientHeight;
    history.addEventListener('pointerdown', () => {
      history.setAttribute('data-scroll-in-flight', String(scroll.scrollTop > 0 && scroll.scrollTop < end));
    }, { once: true });
    const started = new Promise<void>(resolve => scroll.addEventListener('scroll', () => resolve(), { once: true }));
    scroll.scrollTo({ top: end, behavior: 'smooth' });
    await started;
  });
  const history = nav.getByRole('link', { name: 'История' });
  await history.tap();
  await expect(history).toHaveAttribute('data-scroll-in-flight', 'true');
  await expect(history).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/\/history$/);

  await nav.getByRole('link', { name: 'Главная' }).tap();
  await expect(page.getByRole('heading', { name: /Хорошо, что/ })).toBeVisible();
  await scrolling.evaluate(scroll => { scroll.scrollTop = 200; });
  await expect.poll(() => scrolling.evaluate(scroll => scroll.scrollTop)).toBe(200);
  await nav.getByRole('link', { name: 'Планы' }).tap();
  await expect(page).toHaveURL(/\/plans$/);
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
