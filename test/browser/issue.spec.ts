/**
 * Issue-Tab im echten Browser: Mermaid lädt seinen Chunk erst, wenn der Block sichtbar wird
 * (ui.md §2.9.3), ein hochgeladenes Bild erscheint als Vorschau (ui.md §2.9.4), und die Teile
 * stehen schmal untereinander und breit in zwei Spalten (ui.md §2.9 »Aufbau«).
 */
import type { Page } from '@playwright/test';
import { expect, test } from './fixture.ts';

/** 1×1-PNG, ein transparentes Pixel. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** Öffnet das Issue über seine Zeile im Tab Backlog, ohne neue Navigation des Dokuments. */
async function openIssue(page: Page, id: string): Promise<void> {
  await page.locator(`li[data-id="${id}"]`).getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/b/acme/issue/${id}$`));
}

test('renders mermaid', async ({ app, home }) => {
  const body = ['```mermaid', 'graph TD', '  A[Start] --> B[Ende]', '```', ''].join('\n');
  const id = (await home.cli(['new', '-t', 'Diagram', '-d', body])).trim();
  await openIssue(app, id);

  const block = app.locator('.markdown-mermaid');
  await expect(block.locator('svg')).toBeVisible();
  await expect(block.getByRole('alert')).toHaveCount(0);
  await expect(block).toContainText('Start');
});

test('uploads an image attachment and shows it', async ({ app, home }) => {
  const id = (await home.cli(['new', '-t', 'With image'])).trim();
  await openIssue(app, id);

  await app
    .getByLabel('Upload files')
    .setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: PIXEL });
  const preview = app.getByRole('img', { name: 'pixel.png' });
  await expect(preview).toBeVisible();
  await expect
    .poll(() => preview.evaluate((img) => (img as HTMLImageElement).naturalWidth))
    .toBeGreaterThan(0);

  const listed = await home.cli(['attach', 'list', id, '--json']);
  expect(listed).toContain('pixel.png');
});

type Box = { part: string; x: number; y: number; width: number; bottom: number };

/** Sichtbare Teile des Tabs in DOM-Reihenfolge samt Lage, dazu die Lage ihres Containers. */
async function layout(page: Page): Promise<{ parts: Box[]; container: Box }> {
  return page.evaluate(() => {
    const box = (el: Element, part: string) => {
      const r = el.getBoundingClientRect();
      return { part, x: r.x, y: r.y, width: r.width, bottom: r.bottom };
    };
    const els = [...document.querySelectorAll<HTMLElement>('[data-part]')];
    const container = els[0]?.parentElement as HTMLElement;
    return {
      parts: els
        .filter((el) => el.offsetParent !== null)
        .map((el) => box(el, el.dataset.part ?? '')),
      container: box(container, 'container'),
    };
  });
}

/** Jeder Teil 1,5 rem unter seinem Vorgänger in der Spalte, der letzte schließt den Container ab. */
function expectStack(column: Box[]): void {
  for (let i = 1; i < column.length; i++) {
    const [before, part] = [column[i - 1] as Box, column[i] as Box];
    expect(part.y - before.bottom, `${before.part} → ${part.part}`).toBeCloseTo(24, 0);
  }
}

test('narrow one column in the order of the DOM, from 1024 px two columns', async ({
  app,
  home,
}) => {
  const dep = (await home.cli(['new', '-t', 'Voraussetzung'])).trim();
  const body = Array.from({ length: 30 }, (_, i) => `Zeile ${i + 1}`).join('\n\n');
  const id = (await home.cli(['new', '-t', 'Aufbau', '-d', body, '--dep', dep])).trim();
  await openIssue(app, id);
  await expect(app.getByRole('region', { name: 'Description' })).toContainText('Zeile 30');

  // Die Breite meldet der Browser über `change` der Media Query; die Ansicht ordnet danach um.
  await app.setViewportSize({ width: 800, height: 900 });
  await expect
    .poll(async () => (await layout(app)).parts.map((p) => p.part))
    .toEqual([
      'fields',
      'description',
      'relations',
      'props',
      'attachments',
      'dependencies',
      'timeline',
    ]);
  const narrow = await layout(app);
  for (const p of narrow.parts) {
    expect(p.x).toBeCloseTo(narrow.container.x, 0);
    expect(p.width).toBeCloseTo(narrow.container.width, 0);
  }
  expectStack(narrow.parts);

  await app.setViewportSize({ width: 1280, height: 900 });
  await expect.poll(async () => (await layout(app)).parts[1]?.part).toBe('relations');
  const wide = await layout(app);
  const { container } = wide;
  const side = wide.parts.filter((p) => ['fields', 'relations', 'props'].includes(p.part));
  const main = wide.parts.filter((p) => !side.includes(p));
  // Rechts 24 rem, links der Rest abzüglich 1,5 rem Abstand; beide Spalten beginnen oben.
  for (const p of side) {
    expect(p.width).toBeCloseTo(384, 0);
    expect(p.x + p.width).toBeCloseTo(container.x + container.width, 0);
  }
  for (const p of main) {
    expect(p.x).toBeCloseTo(container.x, 0);
    expect(p.width).toBeCloseTo(container.width - 384 - 24, 0);
  }
  expect(side[0]?.y).toBeCloseTo(container.y, 0);
  expect(main[0]?.y).toBeCloseTo(container.y, 0);
  expectStack(side);
  expectStack(main);
  const bottom = Math.max(...wide.parts.map((p) => p.bottom));
  expect(container.bottom).toBeCloseTo(bottom, 0);
});
