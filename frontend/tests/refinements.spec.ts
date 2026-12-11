import { expect, test, type Page } from '@playwright/test';

const viewport = { width: 390, height: 744 };
test.use({ viewport, isMobile: true, hasTouch: true });

async function login(page: Page, account: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Логин').fill(account);
  await page.getByLabel('Пароль').fill(password);
  await page.getByRole('button', { name: 'Войти', exact: true }).tap();
  await expect(page.getByRole('navigation')).toBeVisible();
}

test('mobile quick actions, private custom rituals, fixed journal navigation and original avatar proportions', async ({ browser, page, baseURL }, info) => {
  const account = process.env.ONLY_US_MVP_LOGIN;
  const password = process.env.ONLY_US_MVP_PASSWORD;
  if (!account || !password || !baseURL) throw new Error('Use an isolated paired fixture with ONLY_US_MVP_LOGIN and ONLY_US_MVP_PASSWORD.');

  await page.goto('/register');
  await expect(page.getByText('Личные данные хранятся на сервере', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /партнёр видит/ })).toBeVisible();
  await login(page, account, password);
  const nav = page.getByRole('navigation');

  const partnerContext = await browser.newContext({ baseURL, viewport, isMobile: true, hasTouch: true });
  try {
    const partner = await partnerContext.newPage();
    await login(partner, 'mvp-second', password);
    const partnerNav = partner.getByRole('navigation');
    await partnerNav.getByRole('link', { name: 'Вместе' }).tap();

    await page.getByRole('button', { name: 'Послание', exact: true }).tap();
    const letter = page.getByRole('dialog', { name: 'Новое послание' });
    await expect(letter).toBeVisible();
    await expect(page).toHaveURL(baseURL + '/');
    await letter.getByLabel('Твоё письмо').fill('Послание с главной');
    await letter.getByRole('button', { name: 'Запечатать и отправить' }).tap();
    await expect(letter).toHaveCount(0);
    await partner.getByRole('button', { name: /Запечатанное послание/ }).tap();
    await expect(partner.getByText('Послание с главной')).toHaveCount(0);
    await partner.getByRole('button', { name: 'Открыть послание' }).tap();
    await expect(partner.getByText('Послание с главной')).toBeVisible();
    await partner.getByRole('button', { name: 'Закрыть' }).tap();

    await page.getByRole('button', { name: 'Настроение', exact: true }).tap();
    const mood = page.getByRole('dialog', { name: 'Как ты сейчас?' });
    await expect(page).toHaveURL(baseURL + '/');
    await mood.getByLabel('Настроение').selectOption('happy');
    await mood.getByLabel('Заметка').fill('Радуюсь нашему дню');
    await mood.getByRole('button', { name: 'Поделиться' }).tap();
    await expect(mood).toHaveCount(0);
    await expect(partner.getByText('Радуюсь нашему дню')).toBeVisible();

    await page.locator('.signal-actions').getByRole('button', { name: /^Скучаю/ }).tap();
    await expect(page.getByRole('status').filter({ hasText: 'Сигнал «Скучаю» отправлен' })).toHaveCSS('opacity', '1');
    await page.screenshot({ path: info.outputPath('signal-sent.png') });
    await partner.getByRole('button', { name: /^Уведомления/ }).tap();
    const inbox = partner.getByRole('dialog', { name: 'Уведомления' });
    await expect(inbox.getByRole('link', { name: /Скучаю/ })).toHaveCSS('text-decoration-line', 'none');
    await inbox.getByRole('button', { name: 'Закрыть' }).tap();

    await page.getByRole('button', { name: 'Коснуться' }).tap();
    const touch = page.locator('.together-live');
    await expect(touch).toHaveAttribute('data-wave-state', 'waiting');
    await expect(touch.locator('time')).toHaveText(/^(05:59:\d{2}|06:00:00)$/);
    await expect(touch.getByRole('button', { name: /Отменить/ })).toHaveCount(0);

    await nav.getByRole('link', { name: 'Вместе' }).tap();
    const ritual = page.locator('#ritual');
    await ritual.getByLabel('Своё пожелание').fill('Прогуляться у моря');
    await ritual.getByRole('button', { name: 'Предложить' }).tap();
    await expect(ritual.getByText('Ждём, когда партнёр выберет.')).toBeVisible();
    await expect(ritual.getByLabel('Своё пожелание')).toHaveValue('Прогуляться у моря');
    const partnerRitual = partner.locator('#ritual');
    await expect(partnerRitual.getByText('Прогуляться у моря', { exact: true })).toHaveCount(0);
    await partnerRitual.getByLabel('Своё пожелание').fill('прогуляться у моря');
    await partnerRitual.getByRole('button', { name: 'Предложить' }).tap();
    await expect(partnerRitual.getByText('Прогуляться у моря', { exact: true })).toBeVisible();
    await expect(ritual.getByText('Вы выбрали одно и то же.')).toBeVisible();

    await nav.getByRole('link', { name: 'История' }).tap();
    await page.getByRole('button', { name: 'Сохранить новый момент' }).tap();
    const editor = page.getByRole('dialog', { name: 'Новый момент' });
    const date = editor.getByLabel('Дата', { exact: true });
    const measureDate = () => date.evaluate(element => {
      const { left, width } = element.getBoundingClientRect();
      return { left, width };
    });
    const before = await measureDate();
    await date.fill('2025-03-19');
    expect(await measureDate()).toEqual(before);
    await editor.getByLabel('Название').fill('День в истории');
    await editor.getByLabel('Воспоминание').fill('Этот день хочется запомнить. '.repeat(105));
    await editor.getByRole('button', { name: 'Сохранить момент' }).tap();
    await expect(editor).toHaveCount(0);
    const navBefore = await nav.boundingBox();
    const scroller = page.locator('.tab-scroll');
    await scroller.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    expect(await nav.boundingBox()).toEqual(navBefore);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);

    await nav.getByRole('link', { name: 'Профиль' }).tap();
    await expect(page.getByText(/Фото занимают/)).toHaveCount(0);
    const imageBytes = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 2600;
      canvas.height = 1100;
      const paint = canvas.getContext('2d')!;
      paint.fillStyle = '#7b8e73';
      paint.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png').split(',')[1]!;
    });
    await page.getByLabel('Фотография профиля').setInputFiles({
      name: 'wide.png', mimeType: 'image/png', buffer: Buffer.from(imageBytes, 'base64'),
    });
    await expect(page.getByRole('button', { name: 'Открыть своё фото' })).toBeVisible();
    await partnerNav.getByRole('link', { name: 'Профиль' }).tap();
    await partner.getByRole('button', { name: 'Открыть фото партнёра' }).tap();
    const preview = partner.getByRole('dialog').getByRole('img', { name: /Фото профиля/ });
    await expect(preview).toHaveCSS('object-fit', 'contain');
    await expect.poll(() => preview.evaluate(img => {
      const image = img as HTMLImageElement;
      return [image.naturalWidth, image.naturalHeight];
    })).toEqual([2600, 1100]);
    await partner.screenshot({ path: info.outputPath('partner-avatar.png'), animations: 'disabled' });
  } finally {
    await partnerContext.close();
  }
});
