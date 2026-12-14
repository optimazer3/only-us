import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 390, height: 744 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });

test('signals schedule distinct tones after success and stay quiet on failure', async ({ page }) => {
  const login = process.env.ONLY_US_MVP_LOGIN;
  const password = process.env.ONLY_US_MVP_PASSWORD;
  if (!login || !password) throw new Error('Use an isolated paired fixture.');

  await page.addInitScript(() => {
    const Context = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Context) return;
    const create = Context.prototype.createOscillator;
    Context.prototype.createOscillator = function () {
      const tone = create.call(this);
      const start = tone.start.bind(tone);
      tone.start = when => {
        const data = document.documentElement.dataset;
        const pitch = String(Math.round(tone.frequency.value));
        data.signalTones = data.signalTones ? data.signalTones + ',' + pitch : pitch;
        start(when);
      };
      return tone;
    };
  });
  await page.goto('/login');
  const canPlaySound = await page.evaluate(() => !!(window.AudioContext ||
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext));
  await page.getByLabel('Логин').fill(login);
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).tap();
  await page.getByRole('navigation').getByRole('link', { name: 'Вместе' }).tap();

  const tones = page.locator('html');
  const hug = page.getByRole('button', { name: 'Обнять' });
  const miss = page.getByRole('button', { name: 'Скучаю' });
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let attempts = 0;
  await page.route('**/api/v1/signals', async route => {
    attempts++;
    if (attempts === 2) await delayed;
    if (attempts === 1) await route.fulfill({ status: 503, json: { message: 'Сигнал не отправлен' } });
    else await route.continue();
  });
  await hug.tap();
  await expect(page.getByRole('alert')).toHaveText('Сигнал не отправлен');
  await expect(tones).not.toHaveAttribute('data-signal-tones');
  try {
    await hug.tap();
    await expect.poll(() => attempts).toBe(2);
    await expect(tones).not.toHaveAttribute('data-signal-tones');
  } finally { release(); }
  await expect(page.getByText('Объятие отправлено')).toBeVisible();
  if (canPlaySound) await expect(tones).toHaveAttribute('data-signal-tones', '392,523,659,784');
  await expect(hug).toBeDisabled();
  await expect(miss).toBeEnabled();
  await miss.tap();
  await expect(page.getByText('Сигнал «Скучаю» отправлен')).toBeVisible();
  if (canPlaySound) await expect(tones).toHaveAttribute('data-signal-tones', '392,523,659,784,587,494,440,880');
  else await expect(tones).not.toHaveAttribute('data-signal-tones');
  await page.reload();
  await expect(hug).toBeDisabled();
  await expect(miss).toBeDisabled();
  await expect(hug).toContainText(/Через [45]:\d\d/);
});
