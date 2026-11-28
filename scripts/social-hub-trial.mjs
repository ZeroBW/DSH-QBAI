// Assemble a fresh, unauthenticated Social Hub trial without touching the live profile.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkIsolatedInstall, createOneBotFixture } from './check-isolated-install.mjs';
import { runDsh, startDsh } from './dsh-command.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';
const profile = 'web';
const usage = 'Usage: node scripts/social-hub-trial.mjs [--check] [--no-open] [--port 17943]';

function options(args) {
  let port = 17943;
  let check = false;
  let noOpen = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--check') check = true;
    else if (args[i] === '--no-open') noOpen = true;
    else if (args[i] === '--port' && /^\d+$/.test(args[i + 1])) port = Number(args[++i]);
    else throw new Error(usage);
  }
  if (port < 1024 || port > 65535) throw new Error('Choose a trial port between 1024 and 65535.');
  return { port, check, noOpen };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

async function reservePort(port) {
  const server = createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => server.once('error', reject).listen({ host, port, exclusive: true }, resolve));
  return server;
}

const stopReservation = (server) => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));

function trialEnvironment(base, home, bridge, webPort) {
  // Keep CLI discovery and system executables, not model keys or live runtime overrides.
  const keep = /^(path|pathext|systemroot|systemdrive|windir|comspec|programfiles(\(x86\))?|programw6432|commonprogramfiles(\(x86\))?|public|lang|lc_.*)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => keep.test(key)));
  const isolated = path.join(base, 'user');
  const tmp = path.join(base, 'tmp');
  const local = path.join(isolated, 'AppData', 'Local');
  const roaming = path.join(isolated, 'AppData', 'Roaming');
  const cache = path.join(isolated, '.cache');
  for (const dir of [home, tmp, local, roaming, cache]) fs.mkdirSync(dir, { recursive: true });
  return {
    ...env,
    DSH_HOME: home,
    DSH_WEB_URL: `http://${host}:${webPort}`,
    DSH_SOCIAL_HUB_BRIDGE_ROOT: bridge,
    DSH_SOCIAL_HUB_TRIAL: '1',
    HOME: isolated,
    USERPROFILE: isolated,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    XDG_CONFIG_HOME: path.join(isolated, '.config'),
    XDG_DATA_HOME: path.join(isolated, '.local', 'share'),
    XDG_CACHE_HOME: cache,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    SURFCORE_SKIP_AUTOSTART: '1',
  };
}

function stage(base, home, bridge, port, endpoints) {
  const source = path.join(root, 'src');
  fs.mkdirSync(bridge);
  fs.cpSync(source, path.join(bridge, 'src'), {
    recursive: true,
    filter: (file) => {
      const entry = fs.lstatSync(file);
      return entry.isDirectory() || (entry.isFile() && /\.m?js$/.test(file));
    },
  });
  writeJson(path.join(bridge, 'package.json'), { private: true, type: 'module' });
  fs.symlinkSync(fs.realpathSync(path.join(root, 'node_modules')), path.join(bridge, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const relative of ['public/console.html', 'assets/deepseek娘.png', 'scripts/stop-qq-bot.ps1']) {
    const target = path.join(bridge, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(root, relative), target);
  }
  const { consolePort, wsPort, httpPort } = endpoints;
  const example = path.join(root, 'config.example.json');
  fs.copyFileSync(example, path.join(bridge, 'config.example.json'));
  const defaults = JSON.parse(fs.readFileSync(example, 'utf8'));
  writeJson(path.join(bridge, 'config.json'), {
    ...defaults,
    dsh: { ...defaults.dsh, baseUrl: `http://${host}:${port}`, authToken: '', allowRemote: false },
    snowluma: {
      ...defaults.snowluma,
      wsUrl: `ws://${host}:${wsPort}`,
      httpUrl: `http://${host}:${httpPort}`,
      followDiscoveredEndpoint: false,
      allowLaunch: false,
      accessToken: '',
    },
    consolePort,
    ownerQQ: null,
    admin: null,
    allow: { private: [], groups: [] },
    allowAllWhenEmpty: false,
    sessionCwd: base,
    biliBridge: {
      enabled: false,
      memory: { enabled: false },
      dynamics: { enabled: false, groups: [] },
      share: { enabled: false, groups: [] },
    },
  });
  writeJson(path.join(home, 'surfcore', 'config.json'), {
    platforms: { start: { qq: false, bili: false } },
    bridge: { autoStart: false, startupNotify: false, consoleBase: `http://${host}:${consolePort}` },
    alignment: { enabled: false, autoDetect: false },
    memoryCard: { enabled: false },
    vectorMemory: { enabled: false },
    extensions: { enabled: false },
    updates: { enabled: false },
  });
  writeJson(path.join(home, 'bili-duty', 'config.json'), {
    dmMode: 'off', dmWatch: false, peakValley: false, autoComment: false, replyToComments: false,
  });
}

function checked(label, result) {
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed (${result.status}): ${result.stderr?.trim() ?? ''}`);
  return result.stdout;
}

async function main() {
  const { port, check, noOpen } = options(process.argv.slice(2));
  const reservations = [];
  let fixture;
  const tempRoot = fs.realpathSync(os.tmpdir());
  const prefix = 'dsh-social-hub-trial-';
  const base = fs.mkdtempSync(path.join(tempRoot, prefix));
  const home = path.join(base, 'dsh');
  const bridge = path.join(base, 'bridge');
  console.log(`Trial DSH_HOME: ${home}`);
  try {
    const webPort = await reservePort(check ? 0 : port);
    reservations.push(webPort);
    const consoleReservation = await reservePort(0);
    reservations.push(consoleReservation);
    let endpoints;
    if (check) {
      fixture = await createOneBotFixture();
      endpoints = fixture;
    } else {
      const ws = await reservePort(0);
      reservations.push(ws);
      const http = await reservePort(0);
      reservations.push(http);
      endpoints = { wsPort: ws.address().port, httpPort: http.address().port };
    }
    const env = trialEnvironment(base, home, bridge, webPort.address().port);
    stage(base, home, bridge, webPort.address().port, {
      wsPort: endpoints.wsPort, httpPort: endpoints.httpPort, consolePort: consoleReservation.address().port,
    });
    const exec = { env, cwd: base, encoding: 'utf8', timeout: 150_000, maxBuffer: 8 * 1024 * 1024 };
    const dumpArgs = ['--profile', profile, '--dump-config'];
    checked('DSH profile initialization', runDsh(dumpArgs, exec));
    checked('Social Hub installation', spawnSync(process.execPath, [path.join(root, 'scripts/setup-dsh.mjs'), profile], exec));
    await stopReservation(consoleReservation);
    if (check) {
      await checkIsolatedInstall(home, bridge, exec, fixture);
      console.log('Isolated Social Hub configuration passed.');
      return;
    }
    await stopReservation(webPort);
    const child = startDsh(['--profile', profile, '--host', host, '--port', String(port), ...(noOpen ? ['--no-open'] : [])], {
      env, cwd: base, stdio: 'inherit',
    });
    process.exitCode = await new Promise((resolve, reject) => {
      // Both processes share the foreground console. The installed CLI handles Ctrl+C.
      const interrupt = () => {};
      process.on('SIGINT', interrupt);
      let failure;
      child.once('error', (error) => { failure = error; });
      child.once('close', (code, signal) => {
        process.off('SIGINT', interrupt);
        if (failure) reject(failure);
        else resolve(code ?? (signal === 'SIGINT' ? 130 : 1));
      });
    });
  } finally {
    await Promise.all([
      ...reservations.filter((server) => server.listening).map(stopReservation),
      fixture?.close(),
    ]);
    if (check && path.dirname(base) === tempRoot && path.basename(base).startsWith(prefix)) {
      fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (process.argv.slice(2).includes('--help')) console.log(usage);
else await main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
