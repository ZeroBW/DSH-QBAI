import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve, dirname, join } from 'node:path'

// Point at a test workspace with playwright, react and react-dom installed.
const require = createRequire(join(resolve(process.env.SOCIAL_HUB_BROWSER_DEPS || '.'), 'package.json'))
const { chromium } = require('playwright')
const reactScript = join(dirname(require.resolve('react/package.json')), 'umd/react.production.min.js')
const domScript = join(dirname(require.resolve('react-dom/package.json')), 'umd/react-dom.production.min.js')
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
const browser = await chromium.launch({ executablePath: process.env.SOCIAL_HUB_CHROMIUM || undefined })
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  const writes = []
  const qq = { qq: {}, bili: {}, unified: { platforms: { start: { qq: false } } }, stamps: { qq: 'initial' } }
  const bili = { keywords: ['original'] }
  const vision = { provider: 'openai', engines: { openai: { baseUrl: 'https://example.invalid/v1', model: 'original' } }, reuse: {} }
  let qrAttempt = 0
  let biliBound = false
  let releaseVision
  let visionFailure = true
  page.on('pageerror', (error) => errors.push(String(error)))
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname
    if (url.hostname !== 'sidebar.test') return route.abort()
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
    let data = { ok: true }
    let status = 200
    if (path === '/dsh-surfcore/api/config') data = qq
    if (path === '/dsh-surfcore/api/overview') data = { bili: { available: biliBound } }
    if (path === '/dsh-surfcore/api/bili/qr/poll') {
      assert.equal(url.searchParams.get('id'), 'fixture-qr')
      biliBound = true
      data = { status: 'confirmed', account: { name: 'Fixture Account', mid: '123' } }
    }
    if (path === '/api/bili-duty/status') data = { ok: true, config: bili }
    if (path === '/modlens/config') data = vision
    if (req.method() === 'POST') {
      const payload = req.postDataJSON()
      if (path === '/dsh-surfcore/api/bridge' && ['token-summary', 'local-filter'].includes(payload.action)) {
        return route.fulfill({ json: data })
      }
      writes.push({ path, payload })
      if (path === '/dsh-surfcore/api/config') Object.assign(qq, payload)
      else if (path === '/api/bili-duty/config') {
        Object.assign(bili, payload)
        data = { ok: true, config: bili }
      } else if (path === '/dsh-surfcore/api/bili/qr/start') {
        assert.deepEqual(payload, { target: 'fish', allowSameAsOwner: false })
        if (++qrAttempt === 1) {
          status = 502
          data = { error: 'fixture QR generation failed' }
        } else {
          data = { id: 'fixture-qr', image: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' }
        }
      } else if (path === '/modlens/config') {
        if (visionFailure) {
          await new Promise((done) => { releaseVision = done })
          status = 500
          data = { error: 'fixture save failure' }
          visionFailure = false
        } else Object.assign(vision.engines.openai, payload.engines?.openai ?? {})
      } else throw new Error(`Unexpected write: ${path}`)
    }
    await route.fulfill({ status, json: data })
  })
  await page.goto('http://sidebar.test/')
  await page.addScriptTag({ path: reactScript })
  await page.addScriptTag({ path: domScript })
  await page.addScriptTag({ content: `
    const declarations = new Set(['sidebar.footer.action', 'settings.section', 'settings.plugin.item', 'plugins.bundle.config']);
    const entries = new Map(), listeners = new Map(), pending = new Map(), dictionaries = {};
    const slots = {
      inject(name, callback) {
        if (declarations.has(name)) {
          const result = callback();
          if (result?.next) [...result];
        } else (pending.get(name) ?? pending.set(name, []).get(name)).push(callback);
      },
      register(opts, component) {
        if (!declarations.has(opts.name)) throw Error('Undeclared: ' + opts.name);
        const key = opts.name + '/' + (opts.key ?? opts.id);
        entries.set(key, { opts, component });
        for (const child of Object.keys(opts.children ?? {})) {
          declarations.add(child);
          for (const callback of pending.get(child) ?? []) slots.inject(child, callback);
          pending.delete(child);
        }
        for (const listener of listeners.get(opts.name) ?? []) listener();
        return () => entries.delete(key);
      },
    };
    const locale = {
      register(ns, dict) { dictionaries[ns] = dict; return () => delete dictionaries[ns]; },
      subscribe() { return () => {}; }, getSnapshot() { return { active: 'zh' }; },
    };
    const ctx = { slots, locale, inject: (_keys, cb) => cb(ctx), effect: (cb) => cb() };
    window.__ModuleLoader__ = { load({ id, factory }) {
      const plugin = factory((name) => {
        if (name === 'react') return React;
        if (name === '@deepseek-ai/dsh-client-ui-primitives') return { Input: React.forwardRef((props, ref) => React.createElement('input', { ...props, ref })) };
        throw Error('Unknown dependency: ' + name);
      });
      if (id === 'dsh-social-hub-vision') window.mountVision = () => plugin.apply(ctx);
      else plugin.apply(ctx);
    } };
    window.mountSidebar = (wide) => {
      const h = React.createElement;
      const { opts, component } = entries.get('sidebar.footer.action/dsh-social-hub');
      function Child({ name, owner, dispatch }) {
        const [, rerender] = React.useReducer(x => x + 1, 0);
        React.useEffect(() => {
          const group = listeners.get(name) ?? listeners.set(name, new Set()).get(name);
          group.add(rerender);
          return () => group.delete(rerender);
        }, [name]);
        const row = entries.get(name + '/' + dispatch.entryKey);
        return row ? h(row.component, owner) : dispatch.fallback;
      }
      const renderSlot = (name, owner, dispatch) => h(Child, { name, owner, dispatch });
      const t = (key) => dictionaries[opts.locale].zh[key];
      (window.testRoot ??= ReactDOM.createRoot(document.getElementById('root'))).render(h(component, { wide, t, renderSlot }));
    };
  ` })
  for (const path of ['media/dsh-bili-scroll/client.js', 'plugins/surfcore/lib/client.js', 'media/modlens-bundle/dsh/client.js']) {
    await page.addScriptTag({ content: source(path) })
  }
  await page.evaluate(() => window.mountSidebar(true))
  const launcher = page.getByRole('button', { name: 'dsh-QBAI 设置' })
  const dialog = page.getByRole('dialog', { name: 'dsh-QBAI 设置' })
  await launcher.click()
  await dialog.getByRole('button', { name: 'QQ', exact: true }).click()
  const qqStart = dialog.locator('.qbw-card').filter({ has: page.getByRole('heading', { name: 'QQ 启动', exact: true }) }).getByRole('checkbox')
  await qqStart.check()
  await dialog.getByRole('button', { name: '仅保存（不重启）' }).click()
  await dialog.getByText('已保存', { exact: true }).waitFor()
  assert.equal(writes.at(-1).payload.unified.platforms.start.qq, true)
  assert.equal(writes.at(-1).payload.restartBridge, false)
  assert.deepEqual(writes.at(-1).payload.baseStamp, { qq: 'initial' })

  await dialog.getByRole('button', { name: '概览', exact: true }).click()
  const startCard = dialog.locator('.qbw-card').filter({ has: page.getByRole('heading', { name: '启动', exact: true }) })
  await startCard.getByRole('button', { name: '加载 QQ 账号', exact: true }).waitFor()
  await startCard.getByRole('button', { name: '加载 B 站账号', exact: true }).click()
  await dialog.getByText(/fixture QR generation failed/).waitFor()
  await dialog.getByRole('button', { name: '重新生成', exact: true }).click()
  await dialog.getByRole('img', { name: 'B站登录二维码' }).waitFor()
  await dialog.getByText(/Fixture Account/).waitFor()
  await dialog.getByText('记忆已生成', { exact: true }).waitFor()
  assert.deepEqual(writes.slice(-2).map(({ path }) => path), Array(2).fill('/dsh-surfcore/api/bili/qr/start'))
  await dialog.getByRole('button', { name: '完成', exact: true }).click()

  await dialog.getByRole('button', { name: '刷 B 站', exact: true }).click()
  await dialog.getByRole('button', { name: '偏好', exact: true }).click()
  const keywords = dialog.getByPlaceholder(/一行一个关键词/)
  await keywords.fill('fixture keywords')
  const visionTab = dialog.getByRole('button', { name: '图片理解', exact: true })
  page.once('dialog', (prompt) => prompt.dismiss())
  await visionTab.click()
  assert.equal(await keywords.inputValue(), 'fixture keywords')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await dialog.getByText('关键词 / 排除词 / 人设：已保存').first().waitFor()
  assert.deepEqual(writes.at(-1).payload.keywords, ['fixture keywords'])
  await visionTab.click()
  await dialog.getByText(/此模块未启用或未加载/).waitFor()
  await page.evaluate(() => window.mountVision())
  const model = dialog.getByRole('textbox', { name: '模型', exact: true })
  await model.fill('fixture model')
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await save.click()
  const close = dialog.getByRole('button', { name: '关闭', exact: true })
  await dialog.getByText('操作尚未结束，请等待完成。').waitFor()
  assert.equal(await close.isDisabled(), true)
  await page.keyboard.press('Escape')
  assert.equal(await dialog.isVisible(), true)
  releaseVision()
  await dialog.getByText(/fixture save failure/).waitFor()
  assert.equal(await model.inputValue(), 'fixture model')
  await save.click()
  await dialog.getByText('已保存', { exact: true }).waitFor()
  assert.equal(writes.at(-1).path, '/modlens/config')
  assert.match(JSON.stringify(writes.at(-1).payload), /fixture model/)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  await page.evaluate(() => window.mountSidebar(false))
  await launcher.click()
  await dialog.waitFor()
  await close.click()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(errors, [])
  console.log('Sidebar Chromium smoke: QQ, Bilibili, vision, unsaved changes, failure, busy guard and collapsed sidebar passed.')
} finally {
  await browser.close()
}
