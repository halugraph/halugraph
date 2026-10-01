/**
 * Keyboard shortcuts dialog (Help → Keyboard shortcuts, Ctrl+/): every registry command with keys,
 * the canvas keys and mouse gestures of spec §7.3, search, and closing with Esc.
 */
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Keyboard shortcuts' });
const row = (page: Page, title: string) =>
  dialog(page)
    .getByTestId('shortcut-row')
    .filter({ has: page.getByText(title, { exact: true }) });

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

test('Ctrl+/ lists the global commands, canvas keys and mouse gestures', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await page.keyboard.press('Control+/');
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page).getByRole('textbox', { name: 'Search shortcuts' })).toBeFocused();

  await expect(row(page, 'Save')).toHaveAttribute('aria-label', 'Save: Ctrl+S');
  await expect(row(page, 'Compile')).toHaveAttribute('aria-label', 'Compile: F5 or Ctrl+Enter');
  await expect(row(page, 'Command palette…')).toHaveAttribute('aria-label', 'Command palette…: Ctrl+Shift+P or F1');
  await expect(row(page, 'Keyboard shortcuts')).toHaveAttribute('aria-label', 'Keyboard shortcuts: Ctrl+/');
  await expect(row(page, 'Save').locator('kbd')).toHaveText(['Ctrl', 'S']);

  const canvas = dialog(page).getByRole('region', { name: 'Graph canvas' });
  await expect(canvas.getByText('Undo', { exact: true })).toBeVisible();
  await expect(canvas.getByText('Quick-add a node', { exact: true })).toBeVisible();
  const mouse = dialog(page).getByRole('region', { name: 'Mouse' });
  await expect(mouse.getByText('Pan', { exact: true })).toBeVisible();
  await expect(row(page, 'Move all wires of a port')).toHaveAttribute('aria-label', /Shift\+Drag a port or Right-drag a port/);

  await page.keyboard.press('Escape');
  await expect(dialog(page)).toBeHidden();
});

test('search filters as you type; Help → Keyboard shortcuts opens it too', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: /Keyboard shortcuts/ }).click();
  await expect(dialog(page)).toBeVisible();

  const search = dialog(page).getByRole('textbox', { name: 'Search shortcuts' });
  await search.fill('f5');
  await expect(dialog(page).getByTestId('shortcut-row')).toHaveCount(1);
  await expect(row(page, 'Compile')).toBeVisible();

  // a key combination matches exactly: Ctrl+S is Save, not Save with message… (Ctrl+Shift+S)
  await search.fill('ctrl+s');
  await expect(dialog(page).getByTestId('shortcut-row')).toHaveCount(1);
  await expect(row(page, 'Save')).toBeVisible();
  await search.fill('ctrl+shift+s');
  await expect(dialog(page).getByTestId('shortcut-row')).toHaveCount(1);
  await expect(row(page, 'Save with message…')).toBeVisible();

  await search.fill('wires');
  await expect(row(page, 'Move all wires of a port')).toBeVisible();
  await expect(row(page, 'Save')).toHaveCount(0);

  await search.fill('nothing matches this');
  await expect(dialog(page)).toContainText('No shortcuts match “nothing matches this”.');

  await dialog(page).getByRole('button', { name: 'Close' }).click();
  await expect(dialog(page)).toBeHidden();
});

test('"Full reference" opens the keyboard & mouse page of the docs', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await page.keyboard.press('Control+/');
  await dialog(page).getByRole('button', { name: 'Full reference' }).click();
  await expect(dialog(page)).toBeHidden();
  await expect(page.locator('[data-tour="docs:keyboard-and-mouse"]')).toBeVisible();
  await expect(page.locator('[data-tour="docs:keyboard-and-mouse"]').getByRole('heading', { name: 'Keyboard and mouse', level: 1 })).toBeVisible();
});
