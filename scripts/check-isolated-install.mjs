// Exercise the installed DSH CLI and both bundles without mounting a server or reading live data.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const root = fileURLToPath(new URL('../', import.meta.url));
const home = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-social-hub-install-'));
const env = { ...process.env, DSH_HOME: home, QQ_BRIDGE_SKIP_DSH_INSTALL: '0' };
const windows = process.platform === 'win32';
const args = ['--profile', 'web', '--dump-config'];

function run(command, argv, cwd = home) {
  const result = spawnSync(command, argv, { env, cwd, encoding: 'utf8', timeout: 150_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed (${result.status}): ${result.stderr.trim()}`);
  return result.stdout;
}

function dump() {
  return windows
    ? run(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'dsh.cmd', ...args])
    : run('dsh', args);
}

try {
  dump(); // Materialize the shipped web profile under the fresh DSH_HOME.
  run(process.execPath, [join(root, 'scripts', 'setup-dsh.mjs'), 'web'], root);
  const rows = yaml.load(dump(), { schema: yaml.DEFAULT_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar' })) });
  for (const [id, name] of [
    ['dsh-social-hub', 'dsh-social-hub'], ['bili-scroll', 'dsh-social-hub-bili'],
    ...['snowluma', 'snowluma-host', 'web-search-safe', 'bili-actions'].map((id) => [`mcp-${id}`, '@deepseek-ai/dsh-mcp-client']),
  ]) {
    const matches = rows.filter((row) => row.id === id);
    assert.equal(matches.length, 1, `Expected one ${id} entry`);
    assert.equal(matches[0].name, name);
    if (id.startsWith('mcp-')) assert.equal(matches[0].config.env.DSH_HOME, home);
  }
  assert.equal(rows.filter((row) => row.id === 'qq-mode').length, 1);
  const profile = join(home, 'profiles', 'web');
  run(process.execPath, ['--input-type=module', '-e', `
    for (const name of ['dsh-social-hub', 'dsh-social-hub-bili']) {
      const entry = await import(name);
      if (typeof entry.apply !== 'function') throw new Error('Missing host entry: ' + name);
    }
  `], profile);
  console.log('Isolated DSH install: both bundles, qq-mode and all four MCP entries resolved. No server was started.');
} finally {
  rmSync(home, { recursive: true, force: true });
}
