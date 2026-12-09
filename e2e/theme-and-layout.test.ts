import test from 'node:test';
import assert from 'node:assert/strict';
import { capture } from './fixtures/app.ts';
import { expect } from '@playwright/test';
import type { ActivityKind, EventData } from '../src/activity.ts';
import { setup, groupedFixture } from './fixtures/ui-app.ts';

test('approved light/dark/System UI and responsive routes work without remote traffic', async t => {
  const { page } = await setup(t);
  await expect(page.getByText('Demo mode · fictional repositories and people')).toBeVisible();
  await expect(page.locator('li[data-event-id="demo-tag-1"]')).toContainText('release/2026.11');
  const remoteReads: string[] = [];
  page.on('request', request => {
    if (/\/api\/(refresh|connection|repos)(\?|$)/.test(request.url())) remoteReads.push(request.url());
  });
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Light', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  await capture(page, 'app-light.png', { fullPage: true });
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Dark', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await capture(page, 'app-dark.png', { fullPage: true });
  await page.getByRole('button', { name: 'System', exact: true }).click();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass(/dark/);
  assert.deepEqual(remoteReads, []);
  for (const width of [360, 728, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const route of ['activity/unread', 'activity', 'repositories', 'settings']) {
      await page.goto(`${page.url().split('#')[0]}#${route}`);
      await expect(page.locator('main h1')).toHaveCount(1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${route} overflow at ${width}`);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${page.url().split('#')[0]}#activity/unread`);
  await capture(page, 'app-phone-dark.png', { fullPage: true });
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await capture(page, 'app-phone-light.png', { fullPage: true });
});

test('Light uses the daylight palette, masked sunbeams and flat cards and controls', async t => {
  const { page } = await setup(t);
  const palette = await page.locator('html').evaluate(root => {
    const style = getComputedStyle(root);
    return ['background', 'foreground', 'muted-foreground', 'primary', 'border', 'input'].map(name =>
      style.getPropertyValue(`--${name}`).trim(),
    );
  });
  assert.deepEqual(palette, [
    'oklch(0.955 0.02 236)',
    'oklch(0.17 0.02 264)',
    'oklch(0.44 0.016 264)',
    'oklch(0.488 0.217 264)',
    'oklch(0.9 0.006 264)',
    'oklch(0.865 0.008 264)',
  ]);
  const sky = () =>
    page.locator('body').evaluate(body => {
      const base = getComputedStyle(body, '::before');
      const detail = getComputedStyle(body, '::after');
      return {
        base: base.backgroundImage,
        detail: detail.backgroundImage,
        mask: detail.maskImage,
        repeat: detail.backgroundRepeat,
        size: detail.backgroundSize,
        position: detail.position,
      };
    });
  const daylight = await sky();
  assert.match(daylight.base, /oklch\(0\.995 0\.022 85\)/);
  assert.match(daylight.base, /linear-gradient\(/);
  assert.match(daylight.detail, /^conic-gradient\(/);
  assert.match(daylight.mask, /^radial-gradient\(/);
  assert.equal(daylight.repeat, 'no-repeat');
  assert.equal(daylight.position, 'fixed');

  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  const night = await sky();
  assert.match(night.detail, /^radial-gradient\(circle at 239px 294px/);
  assert.equal(night.mask, 'none');
  assert.equal(night.repeat, 'repeat');
  assert.equal(night.size, '419px 367px, 613px 541px, 877px 769px');
  await page.getByRole('button', { name: 'Light', exact: true }).click();

  const pill = page.locator('.feed .kind.crit .kind-label').first();
  await expect(pill).toHaveCSS('font-weight', '600');
  const criticalTint = await page.locator('body').evaluate(body => {
    const swatch = document.createElement('span');
    swatch.style.backgroundColor = 'color-mix(in srgb, var(--critical) 12%, var(--card))';
    body.append(swatch);
    const color = getComputedStyle(swatch).backgroundColor;
    swatch.remove();
    return color;
  });
  await expect(pill).toHaveCSS('background-color', criticalTint);
  await page.getByRole('button', { name: 'Save filter…' }).click();
  const save = page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true });
  await save.hover();
  const primaryHover = await save.evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished));
    const { backgroundColor, color } = getComputedStyle(element);
    const context = document.createElement('canvas').getContext('2d');
    if (!context) throw new Error('2D canvas is unavailable');
    const luminance = (value: string) => {
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
      const linear = (channel: number) => (channel <= 10 ? channel / 3294.6 : ((channel / 255 + 0.055) / 1.055) ** 2.4);
      return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
    };
    const levels = [luminance(backgroundColor), luminance(color)];
    return (Math.max(...levels) + 0.05) / (Math.min(...levels) + 0.05);
  });
  assert.ok(primaryHover >= 4.5, `Primary action hover contrast is ${primaryHover}`);
  await page.keyboard.press('Escape');
  const summary = page.getByRole('region', { name: 'Activity summary' });
  const headline = await summary.locator('.headline').boundingBox();
  const counts = await summary.locator('.cells').boundingBox();
  assert.ok(headline && counts && counts.y >= headline.y + headline.height, 'Counts sit below the headline on desktop');
  for (const card of [summary, page.locator('.feed'), page.locator('#demo .banner')]) {
    await expect(card).toHaveCSS('backdrop-filter', 'none');
    await expect(card).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  }
  await expect(summary).toHaveCSS('box-shadow', 'none');
  await expect(summary).toHaveCSS('border-top-color', 'oklch(0.9 0.006 264)');
  const header = page.locator('header.app');
  await expect(header).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(header).toHaveCSS('backdrop-filter', 'none');
  await expect(header.getByRole('button', { name: 'Light', exact: true })).toHaveCSS('box-shadow', /1px inset$/);
  const unread = page.getByRole('button', { name: 'Unread only', exact: true });
  await unread.click();
  await expect(unread).toHaveAttribute('aria-pressed', 'true');
  await expect(unread).toHaveCSS('background-image', 'none');
  await expect(unread).toHaveCSS('background-color', /^color\(srgb [\d.]+ [\d.]+ [\d.]+\)$/);
  await expect(unread).toHaveCSS('border-top-color', 'oklch(0.488 0.217 264)');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(summary.locator('.headline')).toBeVisible();
  await expect(summary.locator('.cells')).toBeHidden();
});

test('mixed control rows use one height per size on desktop and phone', async t => {
  const { page, runtime } = await groupedFixture(t);
  runtime.store.setSetting('savedActivityFilters', [
    { id: 'team', name: 'Orders team', filters: { search: '', people: '', kind: '', repoIds: null, view: 'new' } },
  ]);
  await page.reload();
  const height = (selector: string, expected: number) => expect(page.locator(selector)).toHaveCSS('height', `${expected}px`);

  for (const [width, standard, compact] of [
    [1280, 36, 28],
    [390, 44, 36],
  ] satisfies [number, number, number][]) {
    await page.setViewportSize({ width, height: 900 });
    if (width < 640) await expect(page.locator('#activity-filters')).toBeHidden();
    await page.locator('#saved-filter-toggle').click();
    await page.getByRole('option', { name: /Orders team/ }).click();
    if (width < 640) await page.locator('#activity-filters-toggle').click();
    await page.locator('#feed-search').fill(' ');
    for (const theme of ['Light', 'Dark']) {
      await page.getByRole('button', { name: theme, exact: true }).click();
      for (const selector of ['#feed-search', '#kind-toggle', '#clear-filters', '#saved-filter-toggle', '#saved-filter-actions-toggle'])
        await height(selector, standard);
      await height('.rowact [data-action="ack-item"]', compact);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
  }

  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await page.locator('#azure-connection-toggle').click();
  for (const [width, compact] of [
    [390, 36],
    [1280, 28],
  ] satisfies [number, number][]) {
    await page.setViewportSize({ width, height: 900 });
    await height('#connection-repo', compact);
    await height('#check-settings-connection', compact);
  }
});

test('healthy phone catch-up shows first activity and theme icons before the fold', async t => {
  const { page } = await groupedFixture(t);
  for (const theme of ['Light', 'Dark']) {
    await page.getByRole('button', { name: theme, exact: true }).click();
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.locator('#activity-filters')).toBeHidden();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const top = await page
      .locator('li.row')
      .first()
      .evaluate(element => element.getBoundingClientRect().top);
    assert.ok(top < 600, `first activity starts at ${top}px`);
    for (const name of ['System', 'Light', 'Dark']) {
      const box = await page.getByRole('button', { name, exact: true }).boundingBox();
      assert.ok(box && box.x >= 0 && box.x + box.width <= 375 && box.y + box.height < 120);
    }
    await capture(page, `improved-phone-${theme.toLowerCase()}.png`, { fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });
    await capture(page, `improved-desktop-${theme.toLowerCase()}.png`, { fullPage: true });
  }
});

test('activity hover uses color instead of underlining and retains keyboard focus in both themes', async t => {
  const { page } = await groupedFixture(t);
  const title = page.locator('li.row .feed-title');
  for (const theme of ['Light', 'Dark']) {
    await page.getByRole('button', { name: theme, exact: true }).click();
    await page.mouse.move(0, 0);
    const initial = await title.evaluate(element => getComputedStyle(element).color);
    await title.hover();
    const hovered = await title.evaluate(element => ({
      color: getComputedStyle(element).color,
      decoration: getComputedStyle(element).textDecorationLine,
    }));
    assert.equal(hovered.decoration, 'none');
    assert.notEqual(hovered.color, initial);
    await title.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(title).toBeFocused();
    assert.deepEqual(
      await title.evaluate(element => ({ style: getComputedStyle(element).outlineStyle, width: getComputedStyle(element).outlineWidth })),
      { style: 'solid', width: '2px' },
    );
    await capture(page, `hover-${theme.toLowerCase()}.png`, { fullPage: true });
  }
});

test('semantic status colors match rows, imported history, details and trails in both themes', async t => {
  const { page, runtime, event } = await groupedFixture(t);
  const branch = 'refs/heads/feature/example';
  // Rows for the statuses Activity lists. The branch is deleted while the open PR from it is active.
  const cases: [string, ActivityKind, EventData, string, string][] = [
    ['deleted', 'branch-deleted', { evidence: 'push', name: branch }, 'crit', 'Branch deleted'],
    ['failed', 'build', { status: 'completed', result: 'failed' }, 'crit', 'CI failed'],
    ['abandoned', 'pr', { status: 'abandoned' }, 'warn', 'PR abandoned'],
    ['partial', 'build', { status: 'completed', result: 'partiallySucceeded' }, 'warn', 'CI partially succeeded'],
    ['completed', 'pr', { status: 'completed' }, 'ok', 'PR merged'],
    ['open', 'pr', { status: 'active', pullRequestId: 9, sourceRefName: branch }, 'info', 'Already open'],
  ];
  // Statuses Activity never lists as a row keep the same tone on their detail page.
  const detailCases: [string, ActivityKind, EventData, string, string][] = [
    ['canceled', 'build', { status: 'completed', result: 'canceled' }, 'warn', 'Canceled'],
    ['succeeded', 'build', { status: 'completed', result: 'succeeded' }, 'ok', 'Succeeded'],
    ['queued', 'build', { status: 'notStarted' }, 'info', 'Queued'],
    ['created', 'branch-created', {}, 'info', 'New branch'],
    ['push', 'push', {}, 'info', 'Push'],
    ['draft', 'pr', { status: 'active', isDraft: true }, 'neutral', 'Draft PR'],
    ['skipped', 'build', { status: 'completed', result: 'skipped' }, 'neutral', 'Skipped'],
    ['uncertain', 'branch-deleted', { evidence: 'snapshot' }, 'warn', 'No longer listed'],
  ];
  runtime.store.insertEvents(
    [...cases, ...detailCases].map(([id, kind, data], index) => ({
      id: `color-${id}`,
      repoId: 'demo-orders',
      kind,
      branch: 'feature/example',
      title: id,
      time: new Date(Date.now() - 600000 - index * 1000).toISOString(),
      observedAt: new Date(Date.now() - 600000).toISOString(),
      imported: true,
      seen: true,
      data: { ...data, ...(kind === 'build' ? { buildId: 800 + index } : {}) },
    })),
  );
  runtime.store.insertEvents([event('partial-transition', 'completed', 0, 'partiallySucceeded')]);
  await page.goto(page.url().split('#')[0] + '#activity');
  for (const theme of ['Light', 'Dark']) {
    await page.getByRole('button', { name: theme, exact: true }).click();
    const history = page.locator('details[data-group="imported-history"]');
    if (!(await history.evaluate((element: HTMLDetailsElement) => element.open))) await history.locator('summary').first().click();
    for (const [id, , , tone, label] of cases) {
      const row = page.locator(`li[data-event-id="color-${id}"]`);
      await expect(row.locator('.kind')).toHaveText(label);
      await expect(row.locator('.kind')).toHaveClass(new RegExp(`\\b${tone}\\b`));
      await expect(row).toHaveClass(new RegExp(`\\btone-${tone}\\b`));
    }
    await expect(page.locator('li[data-event-id="color-deleted"]')).not.toHaveClass(/(?:^|\s)crit(?:\s|$)/);
    await expect(page.locator('li[data-event-id="color-failed"]')).toHaveClass(/(?:^|\s)crit(?:\s|$)/);
    // Rows fade between backgrounds when the theme changes.
    await page.waitForFunction(() => document.getAnimations().length === 0);
    const contrast = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('The canvas has no 2D context.');
      const rgba = (color: string): [number, number, number, number] => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        // One pixel is always four channels, so the defaults never apply.
        const [red = 0, green = 0, blue = 0, alpha = 0] = context.getImageData(0, 0, 1, 1).data;
        return [red, green, blue, alpha];
      };
      const linear = (value: number) => {
        const c = value / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      };
      const luminance = ([red, green, blue]: [number, number, number, number]) =>
        linear(red) * 0.2126 + linear(green) * 0.7152 + linear(blue) * 0.0722;
      const tokens = getComputedStyle(document.documentElement);
      const names: Record<string, string> = {
        crit: '--critical',
        warn: '--warning',
        ok: '--ok',
        info: '--info',
        neutral: '--muted-foreground',
      };
      return [...document.querySelectorAll<HTMLElement>('li[data-event-id^="color-"]')].map(row => {
        const kind = row.querySelector('.kind');
        const card = row.closest('.card');
        if (!kind || !card) throw new Error(`${row.dataset.eventId} has no status label or card.`);
        const named = Object.entries(names).find(([name]) => kind.classList.contains(name));
        if (!named) throw new Error(`${row.dataset.eventId} has no status tone.`);
        const [tone, defaultToken] = named;
        const token = kind.classList.contains('merged') ? '--merged' : defaultToken;
        const foreground = rgba(getComputedStyle(kind).color);
        // A row's tint is a flat, opaque colour of its own; an untinted row shows the card.
        const background = rgba(getComputedStyle(row).backgroundColor);
        const hasWash = JSON.stringify(background) !== JSON.stringify(rgba(getComputedStyle(card).backgroundColor));
        const first = luminance(foreground),
          second = luminance(background);
        return {
          id: row.dataset.eventId,
          tone,
          hasWash,
          unread: row.classList.contains('new'),
          critical: row.classList.contains('crit'),
          ratio: (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05),
          matchesToken: JSON.stringify(foreground) === JSON.stringify(rgba(tokens.getPropertyValue(token))),
        };
      });
    });
    for (const result of contrast) {
      assert.equal(result.matchesToken, true, `${theme} ${result.id} token`);
      assert.equal(result.hasWash, result.critical || result.unread, `${theme} ${result.id} tint`);
      assert.ok(result.ratio >= 4.5, `${theme} ${result.id} contrast ${result.ratio}`);
    }
    const trail = page.locator('li[data-event-id="partial-transition"] .trail');
    if (!(await trail.evaluate((element: HTMLDetailsElement) => element.open)))
      await page
        .locator('li[data-event-id="partial-transition"] .row-line3')
        .getByRole('button', { name: /updates$/ })
        .click();
    await expect(trail.locator('.status-text.warn')).toHaveText('Partially succeeded');
    await expect(trail.locator('.status-text.crit')).toHaveText('Failed');
    await expect(trail.locator('.status-text.info')).toHaveCount(1);
    await capture(page, `status-colors-${theme.toLowerCase()}.png`, { fullPage: true });
  }
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  await page.locator('li[data-event-id="color-completed"] .feed-title').click();
  await expect(page.locator('#page .status-chip')).toHaveClass(/\bok\b/);
  await expect(page.locator('#page .status-chip')).toHaveText('Merged');
  await expect(page.locator('#page .status-chip')).toHaveCSS('color', 'oklch(0.47 0.1 162)');
  for (const [id, , , tone, label] of detailCases) {
    await page.goto(`${page.url().split('#')[0]}#event/color-${id}`);
    const chip = page.locator('#page .detail-heading .status-chip');
    await expect(chip).toHaveText(label);
    await expect(chip).toHaveClass(new RegExp(`\\b${tone}\\b`));
  }
});

test('at 640px a long repository status pill wraps inside its column instead of covering the checkout status', async t => {
  const { page } = await setup(t);
  const delayed = { state: 'delayed', reason: 'Checks are behind schedule', stream: 'pushes' };
  await page.route('**/api/state', async route => {
    const state = await (await route.fetch()).json();
    const repos = Object.fromEntries(Object.keys(state.syncStatus.repos).map(id => [id, delayed]));
    await route.fulfill({ json: { ...state, demo: false, syncStatus: { overall: { ...delayed, repoId: 'demo-orders' }, repos } } });
  });
  await page.setViewportSize({ width: 640, height: 900 });
  await page.goto(`${page.url().split('#')[0]}#repositories`);
  const entries = page.locator('.repo-entry:not(.repo-disabled)');
  await expect(entries.first().locator('.sync-pill')).toHaveText('Delayed · checks are behind schedule');
  for (const entry of await entries.all()) {
    const [pill, column, checkout] = await Promise.all(
      ['.repo-overview .sync-pill', '.repo-overview', '.repo-checkout-line'].map(selector => entry.locator(selector).boundingBox()),
    );
    assert.ok(pill && column && checkout);
    assert.ok(
      pill.x + pill.width <= column.x + column.width + 0.5,
      `pill ends at ${pill.x + pill.width}, its column at ${column.x + column.width}`,
    );
    const overlaps =
      pill.x < checkout.x + checkout.width &&
      checkout.x < pill.x + pill.width &&
      pill.y < checkout.y + checkout.height &&
      checkout.y < pill.y + pill.height;
    assert.equal(overlaps, false, 'pill and checkout status overlap');
  }
});
