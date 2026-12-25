import { chromium } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
const browser = await chromium.launch(process.env.EDGE ? { channel: 'msedge' } : {});
const ctx = await browser.newContext({ viewport: { width: 1440, height: 950 } });
const page = await ctx.newPage();
page.setDefaultTimeout(15000);
const errors = [];
page.on('pageerror', (err) => {
  errors.push(err.message);
  console.log('pageerror', err.message);
});
page.on('console', (m) => {
  if (m.type() === 'error') console.log(m.text().slice(0, 180));
});
const origin = process.env.WEB_ORIGIN ?? 'http://localhost:5173';
const button = (name) => page.getByRole('button', { name, exact: true });
mkdirSync('.local', { recursive: true });
try {
  await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('.online').waitFor();
  const score = await page.locator('article').first().innerText();
  await page.waitForFunction((old) => document.querySelector('article')?.innerText !== old, score);
  for (const width of [1440, 1024, 768, 390, 375, 320]) {
    await page.setViewportSize({ width, height: 920 });
    await page.screenshot({ path: '.local/view-' + width + '.png' });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    console.log({ width, overflow });
    assert.ok(overflow <= 0);
  }
  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  console.log(
    'axe',
    audit.violations.map((x) => [x.id, x.nodes[0].target, x.nodes[0].failureSummary]),
  );
  await page.getByText('Scorecard', { exact: true }).click();
  await page.getByText('Batter', { exact: true }).first().waitFor();
  await page.setViewportSize({ width: 1440, height: 950 });
  await page.getByText('Ask AI', { exact: true }).click();
  await button('Who is the top scorer?').click();
  await button('Ask question').click();
  await page.locator('.answer').first().waitFor();
  await page.getByLabel('Match question').fill('What is the weather?');
  await button('Ask question').click();
  await page.getByText(/can't answer/).waitFor();
  await page.getByRole('link', { name: 'Live', exact: true }).click();
  await button('Sign in').focus();
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await button('Sign in').click();
  await button('New fan? Create account').click();
  const email = 'browser-' + Date.now() + '@example.test';
  await page.getByLabel('Name', { exact: true }).fill('Local tester');
  await page.getByLabel('Email').fill(email);
  await page.locator('input[name=password]').fill('Local-test-only-123!');
  await button('Create account').click();
  await page.getByLabel('Chat message').fill('idiot');
  await button('Send chat').click();
  await page.getByText('Please keep chat respectful.').waitFor();
  if (process.env.E2E_AI === 'stub') {
    const attempts = [];
    await page.route('**/api/matches/demo/chat', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      attempts.push(route.request().postDataJSON().clientId);
      if (attempts.length === 1) {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        return route.abort('failed');
      }
      return route.continue();
    });
    await page.getByLabel('Chat message').fill('Great shot!');
    await button('Send chat').click();
    await page.locator('.chat [role=alert]').filter({ hasText: /fetch/i }).waitFor();
    await button('Send chat').click();
    await page.getByText('Great shot!', { exact: true }).waitFor();
    await page.waitForFunction(
      () => document.querySelector('input[aria-label="Chat message"]').value === '',
    );
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0], attempts[1]);
    assert.equal(await page.getByText('Great shot!', { exact: true }).count(), 1);
    console.log('Ambiguous chat retry reused UUID');
  }
  await button('6-10').click();
  await button('Lock prediction').click();
  await page.getByText('Prediction saved').waitFor();
  if (process.env.E2E_AI === 'stub') {
    await page.getByRole('link', { name: 'Ranks' }).click();
    await page.getByText(/Your rank/).waitFor({ timeout: 50000 });
  }
  await page.getByText('Sign out', { exact: false }).first().click();
  await button('Sign in').click();
  await page.getByLabel('Email').fill(email);
  await page.locator('input[name=password]').fill('Local-test-only-123!');
  await page.getByRole('dialog').getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('Chat message').waitFor();
  await page.getByRole('link', { name: 'Scorecard' }).click();
  page.on('requestfailed', (r) => console.log('Failed', r.url(), r.failure()?.errorText));
  console.log(
    'Cached',
    await page.evaluate(async () => ({
      worker: !!navigator.serviceWorker.controller,
      files: await Promise.all(
        (await caches.keys()).map(async (k) =>
          (await (await caches.open(k)).keys()).map((r) => r.url),
        ),
      ),
    })),
  );
  await ctx.setOffline(true);
  await page.locator('.notice').waitFor();
  if (process.env.PWA) {
    await page.reload();
    await page.getByText('Batter', { exact: true }).first().waitFor();
    await page.getByText('Stats', { exact: true }).click();
    await page.getByText('Runs per over · Total progression · Wickets').first().waitFor();
    assert.ok(await page.locator('.total').count());
    await page.getByText('Scorecard', { exact: true }).click();
    console.log('Offline reload and first Stats visit OK');
  }
  await ctx.setOffline(false);
  await page.locator('.online').waitFor();
  assert.deepEqual(errors, []);
  assert.equal(audit.violations.length, 0);
  console.log('Journeys passed');
  // Hold the next tab at innings completion and deliberately lose its lazy module.
  const fixture = await (await page.request.get(origin + '/api/matches/demo/snapshot')).json();
  fixture.state.innings.at(-1).complete = true;
  fixture.seq = 200;
  const rows = (seq, length) =>
    Array.from({ length }, (_, i) => ({
      ...fixture.balls[0],
      seq: seq - i,
      commentary: 'Fixture ' + (seq - i),
    }));
  fixture.balls = rows(200, 72);
  const isolated = await browser.newContext({ serviceWorkers: 'block' });
  const tab = await isolated.newPage();
  await tab.routeWebSocket('**/ws?*', () => {});
  await tab.route('**/snapshot', (route) => route.fulfill({ json: fixture }));
  await tab.route('**/recent?*', (route) =>
    route.fulfill({
      json: {
        balls: rows(Number(new URL(route.request().url()).searchParams.get('before')) - 1, 36),
      },
    }),
  );
  await tab.route('**/assets/Charts-*.js', (route) => route.abort());
  await tab.goto(origin);
  await tab
    .getByText(/Innings complete/)
    .first()
    .waitFor();
  assert.equal(
    await tab
      .locator('.players')
      .getByText(/On strike|Non-striker|Bowling/)
      .count(),
    0,
  );
  for (const seq of [128, 92, 56]) {
    await tab.locator('button.more').click();
    await tab.getByText('Fixture ' + seq, { exact: true }).waitFor();
    assert.equal(await tab.locator('article').count(), 36);
  }
  await tab.getByText('Stats', { exact: true }).click();
  await tab.getByText(/Statistics are unavailable/).waitFor();
  assert.ok(await tab.locator('.total').count());
  await tab.getByText('Scorecard', { exact: true }).click();
  await tab.getByText('Batter', { exact: true }).first().waitFor();
  console.log('Bounded history, completed labels and failed lazy import recovered');
  await isolated.close();
} finally {
  await page.screenshot({ path: '.local/final.png' }).catch(() => {});
  await browser.close();
}
