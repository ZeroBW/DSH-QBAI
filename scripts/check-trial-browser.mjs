// Check that the real DSH Web shell loads all three dsh-QBAI settings forms.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const url = new URL(readFileSync(process.env.QBAI_TRIAL_URL_FILE, 'utf8').trim());
assert.ok(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port,
  'The trial URL must name a local Web server.');
const require = createRequire(join(resolve(process.env.SOCIAL_HUB_BROWSER_DEPS || '.'), 'package.json'));
const { chromium } = require('playwright');
const browser = await chromium.launch({ executablePath: process.env.SOCIAL_HUB_CHROMIUM || undefined });
try {
  const page = await browser.newPage();
  await page.route('**/*', (route) => new URL(route.request().url()).origin === url.origin
    ? route.continue() : route.abort());
  const response = await page.goto(url.href);
  assert.equal(response?.status(), 200, 'DSH Web should authenticate the trial browser.');
  const launcher = page.getByRole('button', { name: /dsh-QBAI (设置|settings)/i });
  const welcome = page.getByRole('button', { name: /^(继续|Continue)$/i });
  const later = page.getByRole('button', { name: /^(稍后配置|Configure later|稍后再说|Later)$/i });
  const onboarding = page.getByRole('dialog');
  await launcher.or(welcome).first().waitFor({ timeout: 15_000 });
  if (await welcome.isVisible()) await welcome.click();
  for (let attempt = 0; ; attempt++) {
    try {
      await launcher.click({ timeout: 3_000 });
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      const dismiss = later.or(onboarding.getByRole('button', { name: /^(关闭|Close)$/i })).first();
      if (await dismiss.isVisible()) await dismiss.click();
      else if (await welcome.isVisible()) await welcome.click();
    }
  }
  const dialog = page.getByRole('dialog', { name: /dsh-QBAI (设置|settings)/i });
  await dialog.getByRole('heading', { name: 'dsh-QBAI', exact: true }).waitFor();
  if (process.env.QBAI_TEST_BRIDGE === '1') {
    const tab = (name) => dialog.getByRole('button', { name, exact: true });
    await tab('QQ').click();
    const qqStart = dialog.locator('.qbw-card').filter({ has: page.getByRole('heading', { name: 'QQ 启动', exact: true }) }).getByRole('checkbox');
    await qqStart.check();
    await tab('仅保存（不重启）').click();
    await dialog.getByText('已保存', { exact: true }).waitFor();
    await tab('概览').click();
    const card = dialog.locator('.qbw-card').filter({ has: page.getByRole('heading', { name: /^QQ 桥接/ }) });
    await card.getByText('未运行', { exact: true }).waitFor();
    await card.getByRole('button', { name: '启动', exact: true }).click();
    await card.getByText('运行中', { exact: true }).waitFor({ timeout: 35_000 });
    await card.getByRole('button', { name: '停止', exact: true }).click();
    await card.getByText('未运行', { exact: true }).waitFor({ timeout: 20_000 });
    console.log('Isolated bridge started and stopped from the real DSH Web settings.');
  }
  for (const name of [/刷 B 站|Bilibili/i, /图片理解|Image understanding/i]) {
    await dialog.getByRole('button', { name }).click();
    await dialog.locator('input, textarea, select').first().waitFor();
    assert.equal(await dialog.getByText(/此模块未启用|This module is disabled/).count(), 0);
  }
  console.log('dsh-QBAI settings loaded in DSH Web (QQ, Bilibili, and vision).');
} catch (error) {
  // Playwright navigation errors can include the launch token in the URL.
  const token = url.searchParams.get('token');
  let message = String(error?.message ?? error).replaceAll(url.href, url.origin);
  if (token) message = message.replaceAll(token, '[redacted]');
  throw new Error(message);
} finally {
  await browser.close();
}
