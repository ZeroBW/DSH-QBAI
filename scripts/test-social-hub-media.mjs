import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'
import { execFile, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { promisify } from 'node:util'
import * as vision from '../media/modlens-bundle/dsh/index.js'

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

test('Bili manual run reports missing dependencies and then missing login before spawning', async (t) => {
  const root = scratch(t)
  const plugin = await import(new URL('index.js', packageUrl))
  const { fetch, route } = installHost(t, root, plugin)
  const run = () => request(route, 'POST', '/api/bili-duty/run')
  const missing = await run()
  assert.equal(missing.status, 200)
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.started, false)
  assert.equal(missing.body.code, 'BILI_DEPENDENCIES_MISSING')
  assert.ok(missing.body.hint)

  const venv = join(root, 'bili-duty', '.venv')
  put(join(venv, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), '')
  for (const pkg of ['bilibili_api', 'mcp', 'qrcode']) put(join(venv, 'Lib', 'site-packages', pkg, '__init__.py'), '')
  put(join(root, 'bili-duty', 'bili_credential.json'), '{"sessdata":"fixture-only"}')
  const login = await run()
  assert.equal(login.body.ok, false)
  assert.equal(login.body.started, false)
  assert.equal(login.body.code, 'BILI_LOGIN_REQUIRED')
  assert.ok(login.body.hint)

  put(join(root, 'bili-duty', 'bili_credential.json'), JSON.stringify({ sessdata: 'fixture', bili_jct: 'fixture', buvid3: 'fixture' }))
  put(join(root, 'bili-duty', 'config.json'), JSON.stringify({ headlessProfile: 'legacy-duty' }))
  const profile = await run()
  assert.equal(profile.body.started, false)
  assert.equal(profile.body.code, 'BILI_DUTY_PROFILE_UNAVAILABLE')
  assert.ok(profile.body.hint)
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

test('bundled vision mounts the existing image tool and runs the local CLI', async () => {
  const tools = []
  vision.apply({ tools: { register: (tool) => tools.push(tool) } }, { visionProvider: false })
  assert.deepEqual(tools.map(({ name }) => name), ['modlens_read_image'])
  await assert.rejects(tools[0].execute({ path: '' }, {}), /non-empty string/)
  const cli = fileURLToPath(new URL('../media/modlens-bundle/dist/main.js', import.meta.url))
  assert.equal(execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8' }).trim(), '3.27.5')
})

test('bundled vision reads an image through a loopback-only provider with a fresh home', async (t) => {
  const home = scratch(t)
  const image = join(home, 'pixel.png')
  put(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+VnL0AAAAASUVORK5CYII=', 'base64'))
  const evidence = { summary: 'Test pixel', ocr: { full_text: '', lines: [] }, layout: { regions: [] }, semantics: { scene: 'pixel', entities: [] }, visual: {}, uncertainty: [] }
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push({ route: req.url, request: JSON.parse(Buffer.concat(chunks).toString()) })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(evidence) }, finish_reason: 'stop' }] }))
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  put(join(home, '.modlens', 'config.json'), JSON.stringify({ provider: 'openai', providers: { openai: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture-only', model: 'test-vision', proxy: '',
  } } }))
  const cli = fileURLToPath(new URL('../media/modlens-bundle/dist/main.js', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, [cli, '-i', image, '-p', 'openai', '--timeout', '5000'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, MODLENS_MODEL: '' }, encoding: 'utf8', timeout: 10000,
  })
  assert.equal(JSON.parse(stdout).result.summary, evidence.summary)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].route, '/v1/chat/completions')
  assert.match(requests[0].request.messages[0].content[0].image_url.url, /^data:image\/png;base64,/)
})
