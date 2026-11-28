/** Offline CLI tests. Profiles, bundles, bridge data and backups live under a disposable fixture. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import yaml from 'js-yaml';
import { patchDoc, replaceYamlRows } from './social-hub-migrate.mjs';

const CLI = fileURLToPath(new URL('./social-hub-migrate.mjs', import.meta.url));
const oldId = 'surfcore';
const nextId = 'dsh-social-hub';
const oldBili = 'dsh-bili-scroll';
const nextBili = 'dsh-social-hub-bili';
const oldVision = '@liustack/modlens';
const nextVision = 'dsh-social-hub-vision';
const visionSettings = '  config: { provider: claude-cli, cliTimeoutMs: 90123 } # keep vision settings';
const names = {
  snowluma: 'mcp-snowluma-safe.js',
  'snowluma-host': 'mcp-host-server.js',
  'web-search-safe': 'mcp-web-search-safe.js',
  'bili-actions': 'mcp-bili-actions.js',
};
const link = (dest, src) => fs.symlinkSync(src, dest, process.platform === 'win32' ? 'junction' : 'dir');
const read = p => fs.readFileSync(p, 'utf8');
const json = p => JSON.parse(read(p).replace(/^\uFEFF/, ''));
const put = (p, content) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); };
const putJson = (p, value) => put(p, JSON.stringify(value, null, 2) + '\n');
const patch = p => yaml.load(read(p), { schema: yaml.JSON_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar' })) });
const real = p => fs.realpathSync(p);

function fixture(t, { web = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-social-hub test-'));
  t.after(() => fs.rmSync(tmp, { force: true, recursive: true, maxRetries: 3 }));
  const home = path.join(tmp, 'current .dsh');
  const old = path.join(tmp, 'old bridge');
  const qq = path.join(tmp, "candidate's repo");
  const bundle = path.join(qq, 'plugins', oldId);
  const legacyBundle = path.join(old, 'plugins', oldId);
  const media = path.join(qq, 'media', oldBili);
  const vision = path.join(qq, 'media', 'modlens-bundle');
  for (const [dir, name] of [[bundle, nextId], [legacyBundle, oldId], [media, nextBili]]) putJson(path.join(dir, 'package.json'), { name });
  putJson(path.join(vision, 'package.json'), { name: nextVision, dsh: { bundle: { patch: './cordis.patch.yml' } } });
  put(path.join(vision, 'cordis.patch.yml'), `- insert:\n    - id: modlens\n      name: ${nextVision}\n`);
  for (const dir of [old, qq]) for (const f of ['bridge.js', ...Object.values(names)]) put(path.join(dir, 'src', f), '');
  putJson(path.join(old, 'config.json'), { token: 'fixture-secret-do-not-print' });
  put(path.join(old, 'state', 'sessions.json'), 'old QQ sessions');
  put(path.join(old, 'roles', '角色.md'), '旧角色');
  put(path.join(old, 'audio', '声音.mp3'), Buffer.from([0, 160, 255]));
  for (const dir of ['surfcore', 'bili-duty', 'sessions']) put(path.join(home, dir, 'fixture'), `keep ${dir}`);
  const globalOld = path.join(home, 'plugins', oldId);
  fs.mkdirSync(path.dirname(globalOld));
  link(globalOld, legacyBundle);
  const profiles = {};
  for (const name of web ? ['desktop', 'web'] : ['desktop']) {
    const base = path.join(home, 'profiles', name);
    const pkg = path.join(base, 'package.json');
    const cordis = path.join(base, 'cordis.patch.yml');
    const modules = path.join(base, 'node_modules');
    const bili = name === 'desktop';
    const dependencies = { [oldId]: `link:${globalOld}`, unrelated: '^1' };
    if (bili) Object.assign(dependencies, { [oldBili]: 'file:missing.tgz', [oldVision]: '^88.0.0' });
    putJson(pkg, { name, dependencies, dsh: { profile: { bundles: ['unrelated', ...(bili ? [oldBili, oldVision] : []), oldId] } } });
    fs.mkdirSync(modules);
    link(path.join(modules, oldId), name === 'desktop' ? globalOld : legacyBundle);
    if (bili) {
      put(path.join(modules, oldBili, 'marker'), 'old real Bili install');
      put(path.join(modules, oldVision, 'marker'), 'old Modlens install');
    }
    const other = `# keep ${name} comment\n- insert:\n    - id: custom\n      name: custom\n      config: { prompt: !!js '1 + 2' } # untouched\n`;
    const rows = Object.entries(names).map(([serverName, script]) => ({ id: `mcp-${serverName}`, name: '@deepseek-ai/dsh-mcp-client', config: {
      serverName, transport: 'stdio', command: process.execPath, args: [path.join(old, 'src', script)],
      ...(serverName === 'snowluma' ? { toolCallTimeoutMs: 725000, env: { SAFE: 'keep', QQBILI_QQBOT_ROOT: old } } : {}),
    } }));
    const oldPatch = other + '# managed rows follow\n' + yaml.dump([{ insert: rows }])
      + (bili ? `- id: bili-scroll\n  name: dsh-bili-scroll\n  config: { keep: true }\n- id: modlens\n${visionSettings}\n- id: modlens\n  name: '${oldVision}'\n  disabled: !!js 'false'\n` : '')
      + '# trailing comment\n';
    put(cordis, name === 'desktop' ? '\uFEFF' + oldPatch.replaceAll('\n', '\r\n') : oldPatch);
    if (name === 'web') put(pkg, '\uFEFF' + read(pkg).replaceAll('\n', '\r\n'));
    profiles[name] = { base, pkg, cordis, modules, oldPatch: read(cordis), oldPkg: read(pkg) };
  }
  const args = ['--dsh-home', home, '--old-bridge-root', old, '--bundle-root', bundle, '--qq-root', qq, '--profiles', Object.keys(profiles).join(',')];
  function run(mode, extras = [], options = {}) {
    const stdout = path.join(tmp, 'stdout');
    const stderr = path.join(tmp, 'stderr');
    const out = fs.openSync(stdout, 'w');
    const err = fs.openSync(stderr, 'w');
    let result;
    try {
      result = spawnSync(process.execPath, [CLI, mode, ...(mode !== 'rollback' ? (options.args ?? args) : []), ...extras], {
        cwd: tmp, stdio: ['ignore', out, err], timeout: 60_000, windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, DSH_HOME: path.join(tmp, 'wrong ambient home'), HOME: tmp, USERPROFILE: tmp },
      });
    } finally { fs.closeSync(out); fs.closeSync(err); }
    if (result.error) throw result.error;
    return { status: result.status, stdout: read(stdout), stderr: read(stderr) };
  }
  function apply() {
    const result = run('apply', ['--stopped']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret-do-not-print/);
    return JSON.parse(result.stdout.trimEnd().split('\n').at(-1)).backup;
  }
  return { tmp, home, old, qq, bundle, globalOld, media, vision, profiles, args, run, apply };
}

function denied(result, reason) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, reason);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret-do-not-print/);
}

test('Cordis surgery retains BOM, CRLF, unrelated comments and expression syntax', () => {
  const source = [
    '\uFEFF# comment', '- insert:', '    - id: custom', "      config: { prompt: !!js '1 + 2' } # retain",
    '    - id: mcp-snowluma', '      config: { old: true }', '# retain this comment', '- id: bili-scroll',
    '  name: dsh-bili-scroll', '  config: { keep: true }', '# tail', '',
  ].join('\r\n');
  const parsed = patchDoc(source, 'fixture');
  const rows = [parsed.doc[0].insert[1], parsed.doc[1]];
  const text = replaceYamlRows(parsed, rows, [
    { ...rows[0], config: { env: { DSH_HOME: 'D:\\Existing home' } } }, { ...rows[1], name: nextBili },
  ], 'fixture');
  assert.ok(text.startsWith(source.slice(0, source.indexOf('    - id: mcp-snowluma'))));
  assert.ok(text.includes('# retain this comment\r\n'));
  assert.ok(text.endsWith('# tail\r\n'));
  assert.doesNotMatch(text, /(?<!\r)\n/);
  assert.equal(patchDoc(text, 'fixture').doc[1].name, nextBili);
  const eof = patchDoc('- id: bili-scroll\n  name: dsh-bili-scroll', 'fixture');
  assert.equal(replaceYamlRows(eof, eof.doc, [{ id: 'bili-scroll', name: nextBili }], 'fixture'), `- id: bili-scroll\n  name: ${nextBili}`);
});

test('read-only plan, apply and rollback preserve shared DSH and both legacy media installs', t => {
  const f = fixture(t);
  const { home, old, qq, bundle, media, vision, profiles: { desktop, web }, run } = f;
  denied(run('apply'), /acknowledge with --stopped/);
  const plan = run('plan');
  assert.equal(plan.status, 0, plan.stderr);
  assert.doesNotMatch(plan.stdout + plan.stderr, /fixture-secret-do-not-print/);
  assert.deepEqual(JSON.parse(plan.stdout).profiles, [
    { name: 'desktop', migrateBili: true, vision: 'replace' }, { name: 'web', migrateBili: false, vision: 'add' },
  ]);
  assert.equal(fs.existsSync(path.join(home, 'plugins', nextVision)), false);
  for (const [name, p] of Object.entries({ desktop, web })) {
    assert.equal(read(p.pkg), p.oldPkg, name);
    assert.equal(read(p.cordis), p.oldPatch, name);
  }
  assert.deepEqual(fs.readdirSync(qq).sort(), ['media', 'plugins', 'src']);
  const backup = f.apply();
  assert.match(path.basename(backup), /^\.social-hub-migration-/);
  const events = read(path.join(backup, 'events.log'));
  assert.match(events, / prepared\n\S+ install-started\n\S+ installed-data /);
  assert.match(events, / applied\n$/);
  assert.equal(real(path.join(home, 'plugins', nextId)), bundle);
  assert.equal(real(path.join(home, 'plugins', nextBili)), media);
  assert.equal(real(path.join(desktop.modules, nextBili)), media);
  assert.equal(read(path.join(desktop.modules, oldBili, 'marker')), 'old real Bili install');
  assert.equal(fs.existsSync(path.join(web.modules, nextBili)), false);
  assert.equal(real(path.join(home, 'plugins', nextVision)), vision);
  assert.equal(read(path.join(desktop.modules, oldVision, 'marker')), 'old Modlens install');
  for (const p of [desktop, web]) {
    assert.equal(real(path.join(p.modules, nextVision)), vision);
    const manifest = json(p.pkg);
    assert.equal(Object.hasOwn(manifest.dependencies, oldVision), false);
    assert.equal(real(manifest.dependencies[nextVision].slice('link:'.length)), vision);
    assert.deepEqual(manifest.dsh.profile.bundles, p === desktop
      ? ['unrelated', nextBili, nextVision, nextId] : ['unrelated', nextId, nextVision]);
    assert.equal(real(path.join(p.modules, nextId)), bundle);
    assert.equal(fs.existsSync(path.join(p.modules, oldId)), false);
    assert.equal(Object.hasOwn(json(p.pkg).dependencies, oldId), false);
    assert.ok(json(p.pkg).dsh.profile.bundles.includes(nextId));
    const doc = patch(p.cordis);
    assert.match(read(p.cordis), /prompt: !!js '1 \+ 2' } # untouched/);
    for (const { config } of doc[1].insert) {
      assert.equal(config.env.DSH_HOME, home);
      assert.equal(config.args[0], path.join(qq, 'src', names[config.serverName]));
    }
    assert.equal(doc[1].insert[0].config.toolCallTimeoutMs, 725000);
    assert.deepEqual(doc[1].insert[0].config.env, { SAFE: 'keep', DSH_HOME: home });
  }
  const desktopPatch = patch(desktop.cordis);
  assert.deepEqual(desktopPatch.find(row => row.id === 'bili-scroll'), { id: 'bili-scroll', name: nextBili, config: { keep: true } });
  assert.match(read(desktop.cordis), /- id: modlens\r\n  config: \{ provider: claude-cli, cliTimeoutMs: 90123 \} # keep vision settings\r\n/);
  assert.deepEqual(desktopPatch.at(-1), { id: 'modlens', name: nextVision, disabled: 'false' });
  assert.equal(read(path.join(qq, 'config.json')), read(path.join(old, 'config.json')));
  assert.deepEqual(fs.readFileSync(path.join(qq, 'audio', '声音.mp3')), Buffer.from([0, 160, 255]));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(backup).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(backup, 'journal.json')).mode & 0o777, 0o600);
  }
  const current = json(desktop.pkg);
  current.dependencies.unrelated = '^2';
  current.dependencies.extra = 'new';
  current.dsh.profile.bundles.push('extra');
  putJson(desktop.pkg, current);
  const currentWeb = json(web.pkg);
  currentWeb.dependencies.unrelated = '~2';
  putJson(web.pkg, currentWeb);
  const extraPatch = '- id: custom\r\n  disabled: true\r\n';
  fs.appendFileSync(desktop.cordis, extraPatch);
  const updatedConfig = path.join(qq, 'config.runtime.json');
  putJson(updatedConfig, { token: 'new fixture token' });
  fs.renameSync(updatedConfig, path.join(qq, 'config.json'));
  const runtimeState = path.join(qq, 'state', 'after-cutover.json');
  put(runtimeState, 'new QQ state');
  if (process.platform !== 'win32') fs.chmodSync(runtimeState, 0o644);
  denied(run('rollback', ['--backup', backup]), /acknowledge with --stopped/);
  const rolled = run('rollback', ['--backup', backup, '--stopped']);
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.doesNotMatch(rolled.stdout + rolled.stderr, /fixture-secret-do-not-print|new fixture token/);
  const expectedWeb = JSON.parse(web.oldPkg.slice(1));
  expectedWeb.dependencies.unrelated = '~2';
  assert.deepEqual(json(web.pkg), expectedWeb);
  assert.equal(read(web.cordis), web.oldPatch);
  assert.equal(json(desktop.pkg).dependencies.unrelated, '^2');
  assert.equal(json(desktop.pkg).dependencies.extra, 'new');
  assert.equal(json(desktop.pkg).dependencies[oldBili], 'file:missing.tgz');
  assert.equal(json(desktop.pkg).dependencies[oldVision], '^88.0.0');
  assert.deepEqual(json(desktop.pkg).dsh.profile.bundles, ['unrelated', oldBili, oldVision, oldId, 'extra']);
  assert.deepEqual(patch(desktop.cordis).find(row => row.id === 'modlens' && row.name), { id: 'modlens', name: oldVision, disabled: 'false' });
  assert.ok(read(desktop.cordis).endsWith(extraPatch));
  for (const base of [path.join(home, 'plugins'), desktop.modules, web.modules]) {
    assert.equal(fs.existsSync(path.join(base, nextVision)), false);
  }
  assert.equal(read(path.join(desktop.modules, oldVision, 'marker')), 'old Modlens install');
  assert.equal(real(path.join(desktop.modules, oldId)), real(f.globalOld));
  assert.equal(fs.existsSync(path.join(home, 'plugins', nextId)), false);
  assert.equal(fs.existsSync(path.join(qq, 'state')), false);
  const archivedState = path.join(backup, 'candidate-data', 'state', 'after-cutover.json');
  assert.equal(read(archivedState), 'new QQ state');
  if (process.platform !== 'win32') assert.equal(fs.statSync(archivedState).mode & 0o777, 0o600);
  for (const dir of ['surfcore', 'bili-duty', 'sessions']) assert.equal(read(path.join(home, dir, 'fixture')), `keep ${dir}`);
  assert.equal(read(path.join(old, 'state', 'sessions.json')), 'old QQ sessions');
  assert.match(read(path.join(backup, 'events.log')), /rolled-back/);
  const repeated = run('rollback', ['--backup', backup, '--stopped']);
  assert.equal(repeated.status, 0, repeated.stderr);
});

test('apply refuses incomplete coverage, a busy bridge/updater, real junction collisions and duplicate owned rows', t => {
  const f = fixture(t);
  const { home, old, qq, profiles: { desktop }, args, run } = f;
  denied(run('plan', [], { args: [...args.slice(0, -1), 'desktop'] }), /Unselected profile registers surfcore/);
  put(path.join(old, 'state', 'bridge.lock'), String(process.pid));
  denied(run('apply', ['--stopped']), /Bridge lock PID.*still alive/);
  fs.unlinkSync(path.join(old, 'state', 'bridge.lock'));
  put(path.join(home, 'surfcore', 'updates-pending.json.started'), '{}');
  denied(run('apply', ['--stopped']), /Old updater marker exists/);
  fs.unlinkSync(path.join(home, 'surfcore', 'updates-pending.json.started'));
  const blocked = path.join(desktop.modules, nextId);
  put(path.join(blocked, 'keep'), 'real directory');
  denied(run('apply', ['--stopped']), /Path already exists/);
  assert.equal(read(path.join(blocked, 'keep')), 'real directory');
  fs.unlinkSync(path.join(blocked, 'keep'));
  fs.rmdirSync(blocked);
  fs.appendFileSync(desktop.cordis, '- id: mcp-snowluma\r\n  disabled: true\r\n');
  denied(run('apply', ['--stopped']), /exactly one inserted mcp-snowluma/);
  assert.equal(read(desktop.pkg), desktop.oldPkg);
  assert.equal(fs.existsSync(path.join(qq, 'config.json')), false);
  assert.equal(fs.existsSync(path.join(home, 'plugins', nextId)), false);
});

test('plan rejects stale vision overrides, duplicate inserts, and a conflicting candidate link', t => {
  const { home, vision, profiles: { desktop, web }, run } = fixture(t);
  const orphan = '- id: modlens\n  config: { keep: true }\n';
  fs.appendFileSync(web.cordis, orphan);
  denied(run('plan'), /overrides without @liustack\/modlens/);
  put(web.cordis, web.oldPatch);
  fs.appendFileSync(web.cordis, `- insert:\n    - id: modlens\n      name: '${oldVision}'\n`);
  denied(run('plan'), /conflicting vision entry/);
  put(web.cordis, web.oldPatch);
  link(path.join(web.modules, nextVision), vision);
  denied(run('apply', ['--stopped']), /Path already exists.*dsh-social-hub-vision/);
  assert.equal(read(desktop.pkg), desktop.oldPkg);
  assert.equal(read(web.pkg), web.oldPkg);
  assert.equal(fs.existsSync(path.join(home, 'plugins', nextVision)), false);
});

test('rollback preflights all managed profile fields before writing anything', t => {
  const f = fixture(t);
  const backup = f.apply();
  const { desktop, web } = f.profiles;
  const pristine = read(web.cordis);
  const desktopPkg = read(desktop.pkg);
  put(web.cordis, pristine.replace('toolCallTimeoutMs: 725000', 'toolCallTimeoutMs: 5000'));
  denied(f.run('rollback', ['--backup', backup, '--stopped']), /Conflicting owned Cordis row mcp-snowluma/);
  assert.equal(read(desktop.pkg), desktopPkg);
  assert.equal(real(path.join(desktop.modules, nextId)), f.bundle);
  assert.equal(fs.existsSync(path.join(f.qq, 'config.json')), true);
  put(web.cordis, pristine);
  const doc = json(web.pkg);
  doc.dependencies[nextId] = 'link:other';
  putJson(web.pkg, doc);
  denied(f.run('rollback', ['--backup', backup, '--stopped']), /Conflicting profile bundle entry/);
  assert.equal(read(desktop.pkg), desktopPkg);
});

test('rollback recognizes a partially applied journal and missing optional audio', t => {
  const f = fixture(t, { web: false });
  fs.unlinkSync(path.join(f.old, 'audio', '声音.mp3'));
  fs.rmdirSync(path.join(f.old, 'audio'));
  const backup = f.apply();
  const { desktop } = f.profiles;
  // Recreate an interruption after copying state and setting links, but before writing all profiles.
  put(desktop.cordis, desktop.oldPatch);
  fs.renameSync(path.join(f.qq, 'roles'), path.join(backup, 'staged', 'roles'));
  put(path.join(f.qq, 'audio', 'new.mp3'), 'new optional audio');
  const rolled = f.run('rollback', ['--backup', backup, '--stopped']);
  assert.equal(rolled.status, 0, rolled.stderr);
  assert.equal(read(desktop.pkg), desktop.oldPkg);
  assert.equal(read(desktop.cordis), desktop.oldPatch);
  assert.equal(fs.existsSync(path.join(f.qq, 'audio')), false);
  assert.equal(read(path.join(backup, 'candidate-data', 'audio', 'new.mp3')), 'new optional audio');
  assert.equal(read(path.join(backup, 'staged', 'roles', '角色.md')), '旧角色');
});
