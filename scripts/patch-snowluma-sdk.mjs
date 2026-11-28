// SnowLuma SDK 1.14.22 emits extensionless ESM imports. Repair its installed JavaScript
// before startup and verify the bridge's ESM imports without opening a connection.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const expectedVersion = '1.14.22';

function requireLocalPath(file, kind) {
  const stat = fs.lstatSync(file);
  if (!(kind === 'directory' ? stat.isDirectory() : stat.isFile())) {
    throw new Error(`Expected a regular ${kind}: ${file}`);
  }
}

function collectJs(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectJs(file));
    else if (entry.name.endsWith('.js')) {
      requireLocalPath(file, 'file');
      files.push(file);
    }
  }
  return files;
}

async function patchInstalledSdk() {
  const modules = path.join(root, 'node_modules');
  const scope = path.join(modules, '@snowluma');
  const sdk = path.join(scope, 'sdk');
  const dist = path.join(sdk, 'dist');
  for (const dir of [modules, scope, sdk, dist]) requireLocalPath(dir, 'directory');
  const manifestPath = path.join(sdk, 'package.json');
  requireLocalPath(manifestPath, 'file');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.name !== '@snowluma/sdk' || manifest.version !== expectedVersion) {
    throw new Error(`Expected @snowluma/sdk@${expectedVersion}, found ${manifest.name}@${manifest.version}. Review this patch when changing the SDK version.`);
  }

  const files = new Set(collectJs(dist));
  const changes = new Map();
  // The pinned build emits static imports and re-exports on single lines.
  const relativeFrom = /^((?:import|export) [^\r\n]*? from ')(\.\.?\/[^'\r\n]+)'(?=;)/gm;
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const patched = source.replace(relativeFrom, (_statement, prefix, specifier) => {
      const withExtension = specifier.endsWith('.js') ? specifier : `${specifier}.js`;
      if (!files.has(path.resolve(path.dirname(file), withExtension))) {
        throw new Error(`Unresolved SDK ESM import ${specifier} in ${file}`);
      }
      return `${prefix}${withExtension}'`;
    });
    if (patched !== source) changes.set(file, patched);
  }
  for (const [file, source] of changes) fs.writeFileSync(file, source);

  const { SnowLumaWebSocketClient, text } = await import('@snowluma/sdk');
  if (typeof SnowLumaWebSocketClient !== 'function' || typeof text !== 'function') {
    throw new Error('Missing SnowLumaWebSocketClient or text export');
  }
  console.log(`[patch-snowluma] Verified @snowluma/sdk ESM imports (${changes.size} files repaired).`);
}

try {
  await patchInstalledSdk();
} catch (error) {
  console.error(`[patch-snowluma] ${error.message}`);
  process.exitCode = 1;
}
