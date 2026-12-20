/**
 * Run with Playwright and Chromium installed:
 *   node --test tests/reader_browser.cjs
 * Optional: WHIMSY_READER_URL, WHIMSY_CHROMIUM, WHIMSY_SCREENSHOTS.
 * Campaign data and narrator responses are always synthetic.
 */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const liveUrl = process.env.WHIMSY_READER_URL;
const origin = liveUrl ? new URL(liveUrl).origin : 'http://127.0.0.1:13773';
const ui = path.resolve(__dirname, '../UI');
const campaign = 'reading_fixture';
const config = {
  title: 'Reading Fixture',
  operational_mode: 'classic_cyoa',
  theme: { bg_dark: '#08090a', gold_primary: '#ffcd90' },
  metrics: [{ id: 'turn', label: 'Turn', path: 'turn' }]
};
const paragraphs = [
  'Rain gathers in the seams of the stair. A keeper raises her lantern and makes room for you on the landing.',
  'Across the gap, two lamps mark the old gate. The pale one goes out as the wind comes off the water.',
  'Behind you, the stair is quiet. Someone has wedged a folded note under the iron handrail.'
];
const choiceText = 'Read the folded note';
const narration = (turn, length) =>
  Array.from({ length }, (_, i) => paragraphs[i % paragraphs.length]).join('\n\n') +
  `\n\nThe keeper waits at the landing in scene ${turn}.\n\n### [OPTIONS & TYPABLE REFERENCE]\n**1.** ${choiceText}\n2. Wait beside the lantern\n\n## System State Delta\n\n\`\`\`json\n{"turn": ${turn + 1}}\n\`\`\`\n`;

async function openFixture(browser, options) {
  const context = await browser.newContext({ serviceWorkers: 'block', reducedMotion: 'reduce', ...options });
  await context.addInitScript(() => {
    localStorage.setItem('whimsy_onboarding_seen', 'true');
    localStorage.setItem('whimsy_quickstart_dismissed', 'true');
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const requests = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const bundle = {
    campaign_id: campaign,
    config,
    status_json: { turn: 4 },
    // Deliberately out of order to check chronological rendering on every load path.
    active_turns: [3, 1, 2].map(turn => ({
      name: `turn_000${turn}.md`,
      content: `# Turn ${turn}\n\n## Player Action\nWait at the gate\n\n## GM Response\n${narration(turn, turn === 3 ? 2 : 9)}`
    }))
  };

  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET') {
      requests.push(url.pathname);
      return route.abort();
    }
    if (url.pathname === '/api/campaigns') return route.fulfill({ json: { configs: { [campaign]: config } } });
    if (url.pathname === '/api/campaign') return route.fulfill({ json: bundle });
    if (url.pathname === '/campaign_configs.json') return route.fulfill({ json: { [campaign]: config } });
    if (url.pathname === '/gameplay_manifest.json') return route.fulfill({ json: { [campaign]: bundle } });
    if (url.pathname === '/narrator/tiered_narrator.js') {
      return route.fulfill({
        contentType: 'text/javascript',
        body: `window.tieredNarrator = {
          resolveTurn(options) {
            window.fixtureAction = { action: options.action, provider: options.provider, tier: options.preferredTier };
            return new Promise(resolve => {
              window.finishFixtureTurn = () => resolve(${JSON.stringify({
                outcome: { next_state: { turn: 5 } },
                narration: { tierUsed: 2, text: narration(4, 4) }
              })});
            });
          }
        };`
      });
    }
    if (url.origin !== origin || url.pathname.startsWith('/api/') ||
        ['/telemetry', '/calibration'].includes(url.pathname)) return route.abort();
    if (liveUrl) return route.continue();
    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.join(ui, name);
    if (file.startsWith(ui + path.sep) && existsSync(file)) return route.fulfill({ path: file });
    return route.fulfill({ status: 404 });
  });
  await page.goto(origin);
  await page.locator('.current-scene').getByText('Turn 3', { exact: true }).waitFor();
  return { page, context, requests, errors };
}

async function chooseTheme(page, theme) {
  await page.locator('#reading-theme').click();
  await page.locator('#theme-menu input[value="' + theme + '"]').check();
  await page.keyboard.press('Escape');
}

async function capture(page, name) {
  if (process.env.WHIMSY_SCREENSHOTS) {
    await page.screenshot({ path: path.join(process.env.WHIMSY_SCREENSHOTS, name) });
  }
}

function contrast(foreground, background) {
  const luminance = color => color.match(/[\d.]+/g).slice(0, 3)
    .map(value => Number(value) / 255)
    .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    .reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + .05) / (values[1] + .05);
}

test('reader keeps choices and history in one scroll surface on desktop and phone', async () => {
  const browser = await chromium.launch({ executablePath: process.env.WHIMSY_CHROMIUM });
  try {
    const desktop = await openFixture(browser, { viewport: { width: 1440, height: 900 } });
    const { page } = desktop;
    const picker = page.locator('#reading-theme');
    const scroll = page.getByRole('region', { name: 'Campaign story' });
    const scrollTop = () => scroll.evaluate(element => element.scrollTop);
    const choices = page.locator('.choice-btn');
    assert.equal(await choices.count(), 2);
    assert.ok((await choices.first().innerText()).includes(choiceText));
    const backgrounds = new Map();
    for (const theme of ['frost', 'lamplight', 'twilight', 'azure', 'christmas', 'fireblaze']) {
      await chooseTheme(page, theme);
      await page.locator(`body[data-reading-theme="${theme}"]`).waitFor();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const colors = await page.evaluate(() => {
        const style = selector => getComputedStyle(document.querySelector(selector));
        return {
          story: [style('.current-scene p').color, style('#story-viewport').backgroundColor],
          choice: [style('.choice-desc').color, style('.choice-btn').backgroundColor],
          execute: [style('#submit-action-btn').color, style('#submit-action-btn').backgroundColor]
        };
      });
      backgrounds.set(theme, colors.story[1]);
      for (const [key, pair] of Object.entries(colors)) {
        assert.ok(contrast(...pair) >= 4.5, `${theme} ${key} should meet 4.5:1`);
      }
    }
    assert.equal(new Set(backgrounds.values()).size, 6, JSON.stringify([...backgrounds]));
    await chooseTheme(page, 'frost');
    await page.reload();
    await page.locator('.current-scene').getByText('Turn 3', { exact: true }).waitFor();
    assert.equal(await page.locator('body').getAttribute('data-reading-theme'), 'frost');
    await capture(page, 'fixture-desktop-frost.png');
    await picker.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('body').getAttribute('data-reading-theme'), 'lamplight');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'reading-theme');
    await chooseTheme(page, 'azure');
    const atmosphere = page.locator('.atmosphere');
    assert.equal(await atmosphere.isVisible(), false);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    assert.equal(await atmosphere.isVisible(), true);
    await picker.click();
    await page.getByLabel('Ambient motion').uncheck();
    await page.reload();
    await page.locator('#latest-scene').waitFor();
    assert.equal(await atmosphere.isVisible(), false);
    assert.equal(await page.locator('body').getAttribute('data-reading-theme'), 'azure');

    await page.locator('.turn-history > summary').focus();
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.locator('.history-scene > h2').allTextContents()
      .then(text => text.map(value => value.trim())), ['Turn 1', 'Turn 2']);
    await scroll.evaluate(el => el.scrollTo({ top: 350, behavior: 'instant' }));
    const marginBefore = await scrollTop();
    await chooseTheme(page, 'twilight');
    assert.equal(await scrollTop(), marginBefore);
    await page.getByRole('button', { name: 'Latest scene' }).click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'latest-scene');
    assert.ok(await scrollTop() > marginBefore);
    await page.keyboard.press('1');
    assert.equal(await choices.first().getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: 'Execute Choice' }).click();
    await page.getByRole('status').filter({ hasText: 'Resolving your choice' }).waitFor();
    await scroll.evaluate(el => el.scrollTo({ top: 350, behavior: 'instant' }));
    await page.evaluate(() => window.finishFixtureTurn());
    await page.locator('.current-scene').getByText('Turn 4', { exact: true }).waitFor();
    assert.equal(await scrollTop(), 350);
    assert.equal(await page.locator('.turn-history article').count(), 3);
    assert.equal(await page.evaluate(() => window.fixtureAction.action), '1');
    if (liveUrl) {
      assert.deepEqual(await page.evaluate(() => window.fixtureAction), { action: '1', provider: 'orca', tier: 2 });
    }
    assert.deepEqual(desktop.errors, []);
    assert.deepEqual(desktop.requests, []);
    await desktop.context.close();

    const phone = await openFixture(browser, {
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1
    });
    const mobile = phone.page;
    await chooseTheme(mobile, 'lamplight');
    await capture(mobile, 'fixture-phone-lamplight.png');
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 390);
    await mobile.locator('#campaign-tools > summary').tap();
    await mobile.getByRole('button', { name: 'Settings and API Key' }).tap();
    await mobile.locator('#settings-modal').waitFor();
    await mobile.keyboard.press('Escape');
    await mobile.getByRole('button', { name: 'Tracker and campaign journal' }).tap();
    assert.equal(await mobile.getByRole('button', { name: 'Tracker and campaign journal' }).getAttribute('aria-expanded'), 'true');
    await mobile.locator('[data-tab="shadow-tab"]').tap();
    assert.equal(await mobile.locator('#shadow-tab').isVisible(), true);
    assert.ok(await mobile.locator('#sidebar').evaluate(el => el.scrollWidth === el.clientWidth));
    await mobile.getByRole('button', { name: 'Tracker and campaign journal' }).tap();
    await mobile.locator('.turn-history > summary').tap();
    await mobile.getByRole('button', { name: 'Latest scene' }).tap();
    await mobile.locator('.choice-btn').nth(1).tap();
    assert.equal(await mobile.locator('.choice-btn').nth(1).getAttribute('aria-pressed'), 'true');
    await mobile.locator('#recal-input').fill('Keep your lantern low');
    await mobile.getByRole('button', { name: 'Execute Choice' }).tap();
    await mobile.getByRole('status').filter({ hasText: 'Resolving your choice' }).waitFor();
    await mobile.evaluate(() => window.finishFixtureTurn());
    await mobile.locator('.current-scene').getByText('Turn 4', { exact: true }).waitFor();
    assert.equal(await mobile.evaluate(() => window.fixtureAction.action), '2');
    assert.equal(await mobile.evaluate(() => document.activeElement.id), 'latest-scene');
    await mobile.locator('#submit-action-btn').scrollIntoViewIfNeeded();
    await capture(mobile, 'fixture-phone-choices.png');
    assert.deepEqual(phone.errors, []);
    assert.deepEqual(phone.requests, []);
    await phone.context.close();
  } finally {
    await browser.close();
  }
});
