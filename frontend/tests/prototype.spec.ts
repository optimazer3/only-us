import { expect, test } from '@playwright/test';

const prototype = new URL('../../reference/prototype.html', import.meta.url);
const headings = [
  ['Главная', /Хорошо, что/],
  ['История', /История,/],
  ['Вместе', 'Ближе.'],
  ['Планы', 'Впереди — мы.'],
  ['Профиль', 'Наше пространство'],
] as const;

test('Still Here reference, themes, tabs and both touch animations', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(prototype.href);
  const nav = page.getByRole('navigation');
  for (const [tab, title] of headings) {
    await nav.getByRole('button', { name: tab }).click();
    await expect(page.getByRole('heading', { name: title, level: 1 })).toBeVisible();
    await page.screenshot({ path: info.outputPath('reference-' + tab + '.png'), animations: 'disabled' });
  }
  await page.getByRole('button', { name: 'Светлая' }).click();
  await nav.getByRole('button', { name: 'Главная' }).click();
  await expect(page.locator('body')).toHaveClass('light');
  await page.screenshot({ path: info.outputPath('reference-light.png'), animations: 'disabled' });

  await nav.getByRole('button', { name: 'Вместе' }).click();
  const card = page.locator('.together-live');
  const ritual = page.locator('.ritual');
  await card.scrollIntoViewIfNeeded();
  const touch = card.locator('[data-act=wave]');
  await expect(touch).toBeInViewport();
  const before = await card.boundingBox();
  const adjacent = await ritual.boundingBox();
  const initialScroll = await page.evaluate(() => scrollY);
  for (const state of ['waiting', 'cooldown']) {
    await touch.click();
    await expect(card).toHaveAttribute('data-wave-state', state);
    await expect(card.locator('.touch-stage')).toHaveClass(new RegExp(state === 'waiting' ? 'first' : 'match'));
    await page.screenshot({ path: info.outputPath('reference-touch-' + state + '.png'), animations: 'disabled' });
    const after = await card.boundingBox();
    const next = await ritual.boundingBox();
    for (const dimension of ['x', 'y', 'width', 'height'] as const) {
      expect(Math.abs(after![dimension] - before![dimension])).toBeLessThanOrEqual(1);
      expect(Math.abs(next![dimension] - adjacent![dimension])).toBeLessThanOrEqual(1);
    }
    expect(await page.evaluate(() => scrollY)).toBe(initialScroll);
  }
  await expect(card.locator('.wave-timer')).toHaveText(/0[56]:[0-5]\d:[0-5]\d|06:00:00/);
});
