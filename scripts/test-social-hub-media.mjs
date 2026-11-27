import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import { verifyModlensProfile } from '../media/modlens.mjs'

const packageUrl = new URL('../media/dsh-bili-scroll/', import.meta.url)
const read = (file) => readFileSync(new URL(file, packageUrl), 'utf8')

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'social-hub-media-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function put(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

const putJson = (path, value) => put(path, JSON.stringify(value))

function installHost(t, home, plugin) {
  t.mock.method(globalThis, 'setInterval', () => ({ unref() {} }))
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected live request') })
  const dispose = []
  const tools = new Set()
  let route
  t.after(() => { for (const f of dispose.reverse()) f() })
  plugin.apply({
    get: (key) => key === 'dshHomePath' ? (...segments) => join(home, ...segments) : undefined,
    logger: { info() {}, warn() {} },
    settings: { describe: () => [] },
    tools: { register: (spec) => tools.add(spec.name) },
    webServer: { register: (spec) => { route = spec; return () => {} } },
    effect(fn) {
      const off = fn()
      if (typeof off === 'function') dispose.push(off)
    },
  }, { enabled: true, dmWatch: false, peakValley: false })
  return { fetch, route, tools }
}

async function request(route, method, url) {
  let status
  let body
  await route.handler({ method, url, headers: { host: 'localhost' } }, {
    writeHead(code) { status = code },
    end(value) { if (value) body = JSON.parse(value) },
  })
  return { status, body }
}

test('Bili binds the original mount, routes and media tools without mutating existing files', async (t) => {
  const root = scratch(t)
  const state = join(root, 'bili-duty')
  const duty = join(root, 'profiles', 'bili-duty')
  const { name, version } = JSON.parse(read('package.json'))
  assert.equal(name, 'dsh-social-hub-bili')
  assert.equal(version, '2.5.3')
  assert.match(read('cordis.patch.yml'), /- id: bili-scroll\r?\n\s+name: dsh-social-hub-bili\b/)

  const files = new Map([
    [join(state, 'config.json'), JSON.stringify({ dmWatch: false, dmWatchMinutes: 5, dmReplyPerDay: 3, peakValley: false })],
    [join(state, 'bili_credential.json'), '{"testOnly":true}'],
    [join(state, 'duty.md'), '# custom charter'],
    [join(state, 'charter.sha256'), 'previous checksum'],
    [join(state, 'mcp_server.py'), '# custom adapter'],
    [join(state, 'asr.py'), '# custom asr'],
    [join(state, '.shipped-asr.py.sha'), 'previous checksum'],
    [join(state, 'out', '2025-01-10.md'), '# previous report'],
    [join(state, '.venv', 'sentinel'), 'existing environment'],
    [join(duty, 'cordis.patch.yml'), '# custom duty profile'],
    [join(duty, 'package.json'), '{"name":"local-duty"}'],
  ])
  for (const [file, contents] of files) put(file, contents)
  const plugin = await import(new URL('index.js', packageUrl))
  assert.equal(plugin.name, 'bili-scroll')
  const { fetch, route, tools } = installHost(t, root, plugin)
  assert.equal(route.path, '/api/bili-duty')
  for (const tool of ['bili_search', 'bili_subtitle', 'bili_cover', 'bili_frames', 'bili_status']) {
    assert.ok(tools.has(tool), tool)
  }
  for (const [method, endpoint] of [['GET', 'update'], ['POST', 'upgrade']]) {
    const path = `/api/bili-duty/${endpoint}`
    assert.deepEqual(await request(route, method, path), {
      status: 404,
      body: { ok: false, error: `unknown ${method} ${path}` },
    })
  }
  assert.equal(fetch.mock.callCount(), 0)
  for (const [file, contents] of files) assert.equal(readFileSync(file, 'utf8'), contents, file)
  assert.equal(readFileSync(join(state, 'favops.py'), 'utf8'), read('lib/favops.py'))
  assert.deepEqual(readdirSync(duty).sort(), ['cordis.patch.yml', 'package.json'])
  assert.ok(!readdirSync(state).includes('.mig-2.0.0'))
})

test('a fresh Bili state receives the shipped helper and least-privilege duty profile', async (t) => {
  const root = scratch(t)
  const plugin = await import(new URL('index.js', packageUrl))
  const { fetch } = installHost(t, root, plugin)
  for (const [destination, source] of [
    ['bili-duty/mcp_server.py', 'vendor/bilibili-mcp/mcp_server.py'],
    ['bili-duty/duty.md', 'prompts/duty.md'],
    ['profiles/bili-duty/cordis.patch.yml', 'profile-template/bili-duty/cordis.patch.yml'],
  ]) assert.equal(readFileSync(join(root, destination), 'utf8'), read(source))
  assert.equal(fetch.mock.callCount(), 0)
})

test('Bili browser bundle keeps the settings section under the new module identity', () => {
  let loaded
  const window = {
    __ModuleLoader__: { load: (spec) => { loaded = spec } },
    addEventListener() {},
    removeEventListener() {},
  }
  const document = {
    createElement: () => ({ setAttribute() {}, remove() {} }),
    head: { appendChild() {} },
    addEventListener() {},
    removeEventListener() {},
  }
  vm.runInNewContext(read('client.js'), { window, document }, { filename: fileURLToPath(new URL('client.js', packageUrl)) })
  assert.equal(loaded?.id, 'dsh-social-hub-bili')
  const registered = []
  loaded.factory((name) => {
    assert.equal(name, 'react')
    return { createElement() {} }
  }).apply({
    effect: (fn) => fn(),
    slots: {
      inject: (_name, fn) => fn(),
      register: (opts) => { registered.push(opts); return () => {} },
    },
  })
  assert.ok(registered.some(({ name, id }) => name === 'settings.section' && id === 'bili-scroll'))
})

test('modlens checks the resolved versions for enabled profiles, including nested dependencies', (t) => {
  const root = scratch(t)
  const name = '@liustack/modlens'
  const profile = join(root, 'package.json')
  const installed = join(root, 'node_modules', name)
  const writeBundle = (version, bundles = [name]) => {
    put(profile, '\uFEFF' + JSON.stringify({ dependencies: { [name]: version }, dsh: { profile: { bundles } } }))
  }
  const writePackage = (dir, name, version) => {
    putJson(join(dir, 'package.json'), { name, version })
    put(join(dir, 'index.js'), 'throw new Error("must not evaluate a dependency");\n')
  }
  writeBundle('3.27.5', [])
  assert.equal(verifyModlensProfile(root, 'desktop'), false)
  writeBundle('^3.27.5')
  assert.throws(() => verifyModlensProfile(root, 'desktop'), /at exactly 3\.27\.5/)
  writeBundle('3.27.5')
  writePackage(installed, 'different-package', '3.27.5')
  assert.throws(() => verifyModlensProfile(root, 'desktop'), /expected installed package @liustack\/modlens/)
  writePackage(installed, name, '3.25.2')
  assert.throws(() => verifyModlensProfile(root, 'desktop'), /expected @liustack\/modlens@3\.27\.5/)
  writePackage(installed, name, '3.27.5')
  writePackage(join(root, 'node_modules/commander'), 'commander', '13.1.0')
  writePackage(join(root, 'node_modules/undici'), 'undici', '8.10.0')
  writePackage(join(installed, 'node_modules/undici'), 'undici', '8.13.0')
  assert.equal(verifyModlensProfile(root, 'desktop'), true)
  writePackage(join(installed, 'node_modules/undici'), 'undici', '8.10.0')
  assert.throws(() => verifyModlensProfile(root, 'desktop'), /expected undici@8\.13\.0, found 8\.10\.0/)
  assert.throws(() => verifyModlensProfile(root, 'unknown'), /No .* pin/)
})
