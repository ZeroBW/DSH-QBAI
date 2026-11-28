#!/usr/bin/env node
/** Offline profile and bridge-data cutover. This CLI never starts, stops, or installs a service. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const WIN = process.platform === 'win32';
const OLD = 'surfcore';
const NEXT = 'dsh-social-hub';
const BILI_OLD = 'dsh-bili-scroll';
const BILI_NEXT = 'dsh-social-hub-bili';
const BILI_ROW = 'bili-scroll';
const VISION_OLD = '@liustack/modlens';
const VISION_NEXT = 'dsh-social-hub-vision';
const VISION_ROW = 'modlens';
const LEGACY_VISION_NAMES = new Set([VISION_OLD, `${VISION_OLD}/dsh`]);
const DATA = ['config.json', 'state', 'roles', 'audio'];
const MCP = new Map([
  ['mcp-snowluma', ['snowluma', 'mcp-snowluma-safe.js']],
  ['mcp-snowluma-host', ['snowluma-host', 'mcp-host-server.js']],
  ['mcp-web-search-safe', ['web-search-safe', 'mcp-web-search-safe.js']],
  ['mcp-bili-actions', ['bili-actions', 'mcp-bili-actions.js']],
]);
const jsTag = Symbol('Cordis expression');
const schema = yaml.JSON_SCHEMA.extend(new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  construct: value => ({ [jsTag]: value }),
  predicate: value => value && Object.hasOwn(value, jsTag),
  represent: value => value[jsTag],
}));
const HELP = `Usage:
  node social-hub-migrate.mjs plan --dsh-home ABS --old-bridge-root ABS --bundle-root ABS --qq-root ABS --profiles NAME[,NAME...]
  node social-hub-migrate.mjs apply --dsh-home ABS --old-bridge-root ABS --bundle-root ABS --qq-root ABS --profiles NAME[,NAME...] --stopped
  node social-hub-migrate.mjs rollback --backup ABS --stopped

--bundle-root must be <candidate>/plugins/surfcore; --qq-root must be <candidate>.
Stop all DSH clients, the QQ bridge and the old updater before apply or rollback.
Keep old launchers stopped after apply. The script cannot prove every client is stopped.
Select every profile still registered with the old QQ bridge. Each selected
profile gets dsh-social-hub-vision, replacing its @liustack/modlens registration
if present. Bili is migrated in selected profiles registered with dsh-bili-scroll.
Existing Bili and Modlens files and the legacy global surfcore link remain in place.
Rollback archives candidate QQ data. If an interrupted process left a lock,
confirm no migration CLI is running before removing it.
`;

function check(ok, message) { if (!ok) throw new Error(message); }
function stat(p) { return fs.lstatSync(p, { throwIfNoEntry: false }); }
function isMap(value) { return !!value && Object.getPrototypeOf(value) === Object.prototype; }
function normalized(p) { return WIN ? p.toLowerCase() : p; }
function samePath(a, b) { return normalized(path.resolve(a)) === normalized(path.resolve(b)); }
function contains(dir, child) {
  const relative = path.relative(dir, child);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
function absolute(value, label) {
  check(typeof value === 'string' && path.isAbsolute(value) && !/[\0\r\n]/.test(value)
    && (!WIN || /^[a-z]:[\\/][^:]*$/i.test(value)), `${label} must be an absolute local path`);
  return path.resolve(value);
}
function directory(p) {
  check(stat(p)?.isDirectory(), `Expected a real directory: ${p}`);
  check(samePath(fs.realpathSync(p), p), `Directory path traverses a link: ${p}`);
  return p;
}
function root(value, label) { return directory(fs.realpathSync(absolute(value, label))); }
function file(p) {
  check(stat(p)?.isFile(), `Expected a regular file: ${p}`);
  directory(path.dirname(p));
  return p;
}
function readText(p) { return fs.readFileSync(file(p), 'utf8'); }
function json(text, p) {
  let doc;
  try { doc = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error(`Invalid JSON: ${p}`); }
  check(isMap(doc), `Expected a JSON object: ${p}`);
  return doc;
}
function asJson(doc) { return `${JSON.stringify(doc, null, 2)}\n`; }
function profileJson(doc, original) {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = asJson(doc);
  return bom + (original.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text);
}
function missing(p) { check(!stat(p), `Path already exists; resolve the conflict first: ${p}`); }

/** @param {string} text Cordis patch text. @param {string} p Diagnostic path. @returns Parsed rows and source ranges for offline edits. */
export function patchDoc(text, p) {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = text.slice(bom.length);
  const terminalEol = body.endsWith('\n');
  const input = terminalEol ? body : body + (body.includes('\r\n') ? '\r\n' : '\n');
  const ranges = new Map();
  const stack = [];
  let doc;
  try {
    doc = yaml.load(input, { schema, listener(event, state) {
      if (event === 'open') stack.push(state.position);
      else {
        const start = stack.pop();
        if (state.kind === 'mapping' && !ranges.has(state.result)) ranges.set(state.result, [start, state.position]);
      }
    } });
  } catch { throw new Error(`Invalid Cordis patch YAML: ${p}`); }
  check(doc == null || Array.isArray(doc), `Expected a YAML patch array: ${p}`);
  return { doc: doc ?? [], ranges, bom, body: input, terminalEol };
}
function patchRows(doc, p) {
  const entries = new Map([...MCP.keys()].map(id => [id, []]));
  const bili = [];
  const visionOverrides = [];
  const visionInserts = [];
  function visit(row, inserted, topLevel) {
    check(isMap(row), `Expected a Cordis patch row: ${p}`);
    if (MCP.has(row.id)) entries.get(row.id).push({ row, inserted });
    if (topLevel && row.id === BILI_ROW && Object.hasOwn(row, 'name')) bili.push(row);
    if (topLevel && row.id === VISION_ROW) visionOverrides.push(row);
    if (inserted && (row.id === VISION_ROW || LEGACY_VISION_NAMES.has(row.name) || row.name === VISION_NEXT)) {
      visionInserts.push(row);
    }
    for (const children of [row.insert, row.group ? row.config : undefined]) {
      if (children === undefined) continue;
      check(Array.isArray(children), `Expected Cordis insert/group array: ${p}`);
      for (const child of children) visit(child, true, false);
    }
  }
  for (const row of doc) visit(row, false, true);
  return { entries, bili, visionOverrides, visionInserts };
}
function ownedPatch(parsed, p, bili, vision, addingVision = false) {
  const found = patchRows(parsed.doc, p);
  const rows = [];
  for (const [id, matches] of found.entries) {
    check(matches.length === 1 && matches[0].inserted, `Expected exactly one inserted ${id} and no overrides: ${p}`);
    rows.push(matches[0].row);
  }
  if (bili) {
    check(found.bili.length <= 1, `Ambiguous ${BILI_ROW} name selector: ${p}`);
    rows.push(...found.bili);
  }
  if (vision) {
    check(!addingVision || found.visionOverrides.length === 0,
      `Profile has ${VISION_ROW} overrides without ${VISION_OLD}; resolve the overrides before migration: ${p}`);
    check(found.visionInserts.length === 0 && found.visionOverrides.every(row => !row.insert && !row.group),
      `Profile inserts a conflicting vision entry: ${p}`);
    const named = found.visionOverrides.filter(row => row.name);
    check(named.every(row => LEGACY_VISION_NAMES.has(row.name) || row.name === VISION_NEXT), `Conflicting ${VISION_ROW} name selector: ${p}`);
    rows.push(...named);
  }
  return rows;
}
/** @param {object} parsed Parsed patch and source ranges. @param {object[]} rows Rows to replace. @param {object[]} replacements Corresponding replacements. @param {string} p Diagnostic path. @returns Patch text with unrelated bytes retained. */
export function replaceYamlRows(parsed, rows, replacements, p) {
  const { body, bom, ranges, doc, terminalEol } = parsed;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const edits = [];
  for (const [i, row] of rows.entries()) {
    const [start, end] = ranges.get(row) ?? [];
    check(Number.isInteger(start), `Cannot locate owned Cordis row ${row.id}: ${p}`);
    const first = body.lastIndexOf('\n', start - 1) + 1;
    const prefix = /^( *)- +$/.exec(body.slice(first, start));
    check(prefix, `Owned row ${row.id} must be a standalone block list entry: ${p}`);
    const prefixEnd = body.lastIndexOf('\n', end - 1) + 1;
    check(body.slice(prefixEnd, end).trim() === '', `Unsupported layout for ${row.id}: ${p}`);
    let last = prefixEnd;
    while (last > first) {
      const prev = body.lastIndexOf('\n', last - 2) + 1;
      if (!/^\s*(?:#.*)?$/.test(body.slice(prev, last - 1).trimEnd())) break;
      last = prev;
    }
    check(first < last, `Cannot replace empty Cordis row ${row.id}: ${p}`);
    let rendered;
    try { rendered = yaml.dump([replacements[i]], { schema, noRefs: true, lineWidth: -1 }); }
    catch { throw new Error(`Cannot serialize owned row ${row.id}: ${p}`); }
    edits.push([first, last, rendered.trimEnd().split('\n').map(line => prefix[1] + line).join(eol) + eol]);
  }
  let result = body;
  for (const [first, last, text] of edits.sort((a, b) => b[0] - a[0])) result = result.slice(0, first) + text + result.slice(last);
  const next = new Map(rows.map((row, i) => [row, replacements[i]]));
  function swap(value) {
    if (next.has(value)) return next.get(value);
    if (Array.isArray(value)) return value.map(swap);
    if (!isMap(value) || Object.hasOwn(value, jsTag)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, val]) => [key, swap(val)]));
  }
  check(equal(patchDoc(bom + result, p).doc, swap(doc)), `Owned Cordis edits would change unrelated YAML: ${p}`);
  return bom + (terminalEol ? result : result.slice(0, -eol.length));
}

function bundles(doc, p) {
  check(isMap(doc.dependencies) && isMap(doc.dsh) && isMap(doc.dsh.profile)
    && Array.isArray(doc.dsh.profile.bundles) && doc.dsh.profile.bundles.every(name => typeof name === 'string'),
  `Missing dependencies or dsh.profile.bundles: ${p}`);
  return doc.dsh.profile.bundles;
}
function membership(doc, id, p) {
  const present = Object.hasOwn(doc.dependencies, id);
  const count = bundles(doc, p).filter(name => name === id).length;
  check(count === Number(present) && (!present || typeof doc.dependencies[id] === 'string'), `Inconsistent ${id} dependency and bundle list: ${p}`);
  return present;
}
function replaceBundle(doc, from, to, spec, p) {
  check(membership(doc, from, p) && !membership(doc, to, p), `Expected ${from}, not ${to}: ${p}`);
  doc.dependencies = Object.fromEntries(Object.entries(doc.dependencies).map(([name, value]) => name === from ? [to, spec] : [name, value]));
  const list = bundles(doc, p);
  list[list.indexOf(from)] = to;
}
function linkValue(p) { return `link:${p.split(path.sep).join('/')}`; }
function linkTarget(p) {
  if (!stat(p)) return null;
  check(stat(p).isSymbolicLink(), `Expected a junction or symlink, not a real path: ${p}`);
  return fs.readlinkSync(p);
}
function linkEquals(p, expected) {
  const actual = linkTarget(p);
  if (actual === null || expected === null) return actual === expected;
  return samePath(path.resolve(path.dirname(p), actual), path.resolve(path.dirname(p), expected));
}
function resolvesTo(p, target) { return samePath(fs.realpathSync(p), target); }
function verifyLegacyGlobal({ home, old }) {
  const legacy = path.join(home, 'plugins', OLD);
  check(linkTarget(legacy) && resolvesTo(legacy, path.join(old, 'plugins', OLD)), `Legacy global junction does not point to the requested old bridge: ${legacy}`);
}
function validateName(name) {
  check(/^[a-z\d_@][a-z\d_.@-]*$/i.test(name) && !name.endsWith('.') && !/^node_modules$/i.test(name)
    && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name), `Invalid profile name: ${name}`);
}
function off(roots) {
  for (const base of [path.join(roots.home, OLD), roots.old, path.join(roots.old, 'state'), roots.qq, path.join(roots.qq, 'state')]) {
    for (const marker of ['updates-pending.json', 'updates-pending.json.started']) {
      if (stat(path.join(base, marker))) throw new Error(`Old updater marker exists; resolve it before cutover: ${path.join(base, marker)}`);
    }
  }
  for (const base of [roots.old, roots.qq]) {
    if (stat(path.join(base, 'state'))) directory(path.join(base, 'state'));
    const lock = path.join(base, 'state', 'bridge.lock');
    if (!stat(lock)) continue;
    const pid = Number(readText(lock).trim());
    check(Number.isSafeInteger(pid) && pid > 0, `Cannot verify bridge status from invalid lock: ${lock}`);
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') continue; throw new Error(`Cannot prove bridge PID ${pid} stopped: ${lock}`); }
    throw new Error(`Bridge lock PID ${pid} is still alive: ${lock}`);
  }
}
function inspectTree(p) {
  const s = stat(p);
  check(s && (s.isDirectory() || (s.isFile() && s.nlink === 1)), `Refusing link, hard link or special file: ${p}`);
  if (s.isDirectory()) for (const n of fs.readdirSync(p)) inspectTree(path.join(p, n));
}
function assertProfileCoverage(home, selected) {
  const profiles = path.join(home, 'profiles');
  for (const entry of fs.readdirSync(profiles, { withFileTypes: true })) {
    if (selected.some(name => normalized(name) === normalized(entry.name))) continue;
    const dir = path.join(profiles, entry.name);
    check(!entry.isSymbolicLink(), `Unselected linked profile cannot be checked: ${dir}`);
    if (!entry.isDirectory()) continue;
    const pkgPath = path.join(dir, 'package.json');
    if (stat(pkgPath)) {
      const pkg = json(readText(pkgPath), pkgPath);
      for (const id of [OLD, NEXT]) {
        check(!Object.hasOwn(pkg.dependencies ?? {}, id) && !pkg.dsh?.profile?.bundles?.includes(id), `Unselected profile registers ${id}; include or disable it first: ${dir}`);
      }
    }
    const patchPath = path.join(dir, 'cordis.patch.yml');
    if (stat(patchPath)) {
      const { entries } = patchRows(patchDoc(readText(patchPath), patchPath).doc, patchPath);
      check(![...entries.values()].some(rows => rows.length), `Unselected profile contains social-hub MCP rows: ${dir}`);
    }
  }
}

function makePlan(opts) {
  const roots = {
    home: root(opts['dsh-home'], '--dsh-home'), old: root(opts['old-bridge-root'], '--old-bridge-root'),
    bundle: root(opts['bundle-root'], '--bundle-root'), qq: root(opts['qq-root'], '--qq-root'),
  };
  const { home, old, bundle, qq } = roots;
  check(samePath(bundle, path.join(qq, 'plugins', 'surfcore')), '--bundle-root must be <qq-root>/plugins/surfcore');
  for (const [a, b] of [[home, old], [home, qq], [old, qq]]) {
    check(!contains(a, b) && !contains(b, a), `Data roots must be separate: ${a} and ${b}`);
  }
  check(json(readText(path.join(bundle, 'package.json')), bundle).name === NEXT, `Expected bundle package ${NEXT}: ${bundle}`);
  for (const base of [old, qq]) file(path.join(base, 'src', 'bridge.js'));
  for (const [, [, script]] of MCP) file(path.join(qq, 'src', script));
  const profiles = opts.profiles.split(',');
  for (const name of profiles) validateName(name);
  check(new Set(profiles.map(normalized)).size === profiles.length, 'Duplicate profile names');
  for (const name of ['plugins', 'profiles']) directory(path.join(home, name));
  off(roots);
  assertProfileCoverage(home, profiles);
  const data = DATA.filter(name => {
    missing(path.join(qq, name));
    const source = path.join(old, name);
    if (name === 'config.json') { json(readText(source), source); }
    else if (name !== 'state' && !stat(source)) return false;
    else directory(source);
    inspectTree(source);
    return true;
  });
  verifyLegacyGlobal(roots);
  const globalNext = path.join(home, 'plugins', NEXT);
  missing(globalNext);
  const vision = directory(path.join(qq, 'media', 'modlens-bundle'));
  const visionManifest = json(readText(path.join(vision, 'package.json')), vision);
  check(visionManifest.name === VISION_NEXT && visionManifest.dsh?.bundle?.patch === './cordis.patch.yml',
    `Expected vision bundle ${VISION_NEXT} with ./cordis.patch.yml: ${vision}`);
  const visionPatch = path.join(vision, 'cordis.patch.yml');
  const { visionInserts } = patchRows(patchDoc(readText(visionPatch), visionPatch).doc, visionPatch);
  check(visionInserts.length === 1 && visionInserts[0].id === VISION_ROW && visionInserts[0].name === VISION_NEXT,
    `Expected exactly one inserted ${VISION_ROW} entry named ${VISION_NEXT}: ${visionPatch}`);
  const globalVision = path.join(home, 'plugins', VISION_NEXT);
  missing(globalVision);
  const links = [{ file: globalNext, before: null, after: bundle }, { file: globalVision, before: null, after: vision }];
  const profilePlans = [];
  let media;
  for (const name of profiles) {
    const base = directory(path.join(home, 'profiles', name));
    const modules = directory(path.join(base, 'node_modules'));
    const pkgPath = path.join(base, 'package.json');
    const patchPath = path.join(base, 'cordis.patch.yml');
    const oldPkg = readText(pkgPath);
    const oldPatch = readText(patchPath);
    const pkg = json(oldPkg, pkgPath);
    const parsed = patchDoc(oldPatch, patchPath);
    const useBili = membership(pkg, BILI_OLD, pkgPath);
    check(!membership(pkg, BILI_NEXT, pkgPath), `Candidate Bili already registered: ${pkgPath}`);
    const oldLink = path.join(modules, OLD);
    const newLink = path.join(modules, NEXT);
    const previousTarget = linkTarget(oldLink);
    check(previousTarget && resolvesTo(oldLink, path.join(old, 'plugins', OLD)), `Legacy profile junction points outside the requested old bridge: ${oldLink}`);
    check(typeof pkg.dependencies[OLD] === 'string' && pkg.dependencies[OLD].startsWith('link:')
      && resolvesTo(path.resolve(base, pkg.dependencies[OLD].slice(5)), path.join(old, 'plugins', OLD)), `Legacy dependency points outside the requested old bridge: ${pkgPath}`);
    missing(newLink);
    links.push({ file: newLink, before: null, after: globalNext }, { file: oldLink, before: previousTarget, after: null });
    replaceBundle(pkg, OLD, NEXT, linkValue(globalNext), pkgPath);
    if (useBili) {
      if (!media) {
        media = directory(path.join(qq, 'media', BILI_OLD));
        check(json(readText(path.join(media, 'package.json')), media).name === BILI_NEXT, `Expected Bili bundle package ${BILI_NEXT}: ${media}`);
        const target = path.join(home, 'plugins', BILI_NEXT);
        missing(target);
        links.unshift({ file: target, before: null, after: media });
      }
      const globalBili = path.join(home, 'plugins', BILI_NEXT);
      const profileBili = path.join(modules, BILI_NEXT);
      missing(profileBili);
      links.push({ file: profileBili, before: null, after: globalBili });
      replaceBundle(pkg, BILI_OLD, BILI_NEXT, linkValue(globalBili), pkgPath);
    }
    const hadVision = membership(pkg, VISION_OLD, pkgPath);
    check(!membership(pkg, VISION_NEXT, pkgPath), `Candidate vision already registered: ${pkgPath}`);
    const profileVision = path.join(modules, VISION_NEXT);
    missing(profileVision);
    links.push({ file: profileVision, before: null, after: globalVision });
    if (hadVision) replaceBundle(pkg, VISION_OLD, VISION_NEXT, linkValue(globalVision), pkgPath);
    else {
      pkg.dependencies[VISION_NEXT] = linkValue(globalVision);
      bundles(pkg, pkgPath).push(VISION_NEXT);
    }
    const rows = ownedPatch(parsed, patchPath, useBili, true, !hadVision);
    const replacements = rows.map(row => {
      if (row.id === VISION_ROW) {
        check(hadVision && LEGACY_VISION_NAMES.has(row.name), `Conflicting ${VISION_ROW} name selector: ${patchPath}`);
        return { ...row, name: VISION_NEXT };
      }
      if (row.id === BILI_ROW) {
        check(row.name === BILI_OLD && !row.insert, `Conflicting ${BILI_ROW} selector: ${patchPath}`);
        return { ...row, name: BILI_NEXT };
      }
      const [serverName, script] = MCP.get(row.id);
      const expected = path.join(old, 'src', script);
      const cfg = row.config;
      check(row.name === '@deepseek-ai/dsh-mcp-client' && isMap(cfg) && cfg.serverName === serverName
        && cfg.transport === 'stdio' && typeof cfg.command === 'string' && Array.isArray(cfg.args)
        && cfg.args.length > 0 && typeof cfg.args[0] === 'string' && path.isAbsolute(cfg.args[0])
        && resolvesTo(cfg.args[0], expected), `Conflicting MCP server ${row.id}: ${patchPath}`);
      check(!cfg.env || isMap(cfg.env), `Invalid MCP environment for ${row.id}: ${patchPath}`);
      const env = { ...cfg.env, DSH_HOME: home };
      for (const key of ['SURFCORE_ROOT', 'SURFCORE_QQBOT_ROOT', 'QQBILI_QQBOT_ROOT']) delete env[key];
      return { ...row, config: { ...cfg, args: [path.join(qq, 'src', script), ...cfg.args.slice(1)], env } };
    });
    profilePlans.push({ name, useBili, hadVision, files: [
      { file: pkgPath, type: 'package', before: oldPkg, after: profileJson(pkg, oldPkg) },
      { file: patchPath, type: 'patch', before: oldPatch, after: replaceYamlRows(parsed, rows, replacements, patchPath) },
    ] });
  }
  return { version: 1, roots, data, profiles: profilePlans, links };
}

// PowerShell receives the path via a variable; stdout/stderr cannot expose file contents.
function privateAcl(p, verify = false, recursive = false) {
  if (!WIN) {
    const s = stat(p);
    check(s?.uid === process.getuid(), `Expected current user to own: ${p}`);
    if (!verify && recursive) fs.chmodSync(p, s.isDirectory() ? 0o700 : s.mode & 0o700);
    else check(!(s.mode & 0o077), `Expected owner-only permissions: ${p}`);
    if (recursive && s.isDirectory()) for (const name of fs.readdirSync(p)) privateAcl(path.join(p, name), verify, true);
    return;
  }
  const binary = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(binary, ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    try {
      $p = $env:SOCIAL_HUB_ACL_TARGET
      $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
      function Seal($item) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected reparse point' }
        $dir = $item.PSIsContainer
        # Read ownership for verification without requesting the privileged SACL.
        $sections = [Security.AccessControl.AccessControlSections]'Owner,Access'
        $acl = $item.GetAccessControl($sections)
        if (${verify ? '$false' : '$true'}) {
          if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me.Value) { throw 'File is not owned by the current user' }
          $acl.SetAccessRuleProtection($true,$false)
          foreach ($rule in $acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])) {
            $acl.RemoveAccessRuleSpecific($rule)
          }
          $inherit = if ($dir) { 'ContainerInherit,ObjectInherit' } else { 'None' }
          $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl',$inherit,'None','Allow'))
          $item.SetAccessControl($acl)
          $acl = $item.GetAccessControl($sections)
        }
        $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
        if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me.Value -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $me.Value -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { exit 2 }
        if ($dir -and $rules[0].InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit') { exit 2 }
        if ($dir -and ${recursive ? '$true' : '$false'}) {
          Get-ChildItem -LiteralPath $item.FullName -Force | ForEach-Object { Seal $_ }
        }
      }
      Seal (Get-Item -LiteralPath $p -Force)
    } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 3 }
  `], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, timeout: 30_000,
    env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', SOCIAL_HUB_ACL_TARGET: p } });
  check(result.status === 0, `Could not ${verify ? 'verify' : 'set'} owner-only Windows ACL: ${p} (${result.error?.code ?? result.status})`);
}
function writeSynced(p, content, mode = 0o600, protect = false) {
  const fd = fs.openSync(p, 'wx', mode);
  try {
    if (protect && WIN) privateAcl(p);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
function syncDir(dir) {
  if (WIN) return; // Node cannot open Windows directories for fsync.
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function atomicProfileWrite(p, expected, content) {
  check(readText(p) === expected, `Profile changed during migration: ${p}`);
  if (expected === content) return;
  const temp = path.join(path.dirname(p), `.social-hub-${randomUUID()}.tmp`);
  try {
    writeSynced(temp, content, 0o600, true);
    if (!WIN) fs.chmodSync(temp, stat(p).mode & 0o777);
    check(readText(p) === expected, `Profile changed during migration: ${p}`);
    fs.renameSync(temp, p);
    syncDir(path.dirname(p));
  } finally { if (stat(temp)?.isFile()) fs.unlinkSync(temp); }
}
function ensurePrivateDir(p) {
  fs.mkdirSync(p, { mode: 0o700 });
  privateAcl(p);
  return p;
}
function copyData(src, dest, top) {
  const s = stat(src);
  check(s && (s.isDirectory() || (s.isFile() && s.nlink === 1)), `Source changed during copy: ${src}`);
  if (s.isDirectory()) {
    fs.mkdirSync(dest, { mode: 0o700 });
    if (top) privateAcl(dest);
    for (const name of fs.readdirSync(src)) copyData(path.join(src, name), path.join(dest, name), false);
    syncDir(dest);
  } else {
    // Source files may be large. Child files inherit the staged directory ACL.
    const out = fs.openSync(dest, 'wx', (s.mode & 0o100) ? 0o700 : 0o600);
    try {
      if (top && WIN) privateAcl(dest);
      const input = fs.openSync(src, 'r');
      try {
        const buffer = Buffer.allocUnsafe(256 * 1024);
        for (let n; (n = fs.readSync(input, buffer)) !== 0;) {
          for (let at = 0; at < n;) at += fs.writeSync(out, buffer, at, n - at);
        }
      } finally { fs.closeSync(input); }
      fs.fsyncSync(out);
    } finally { fs.closeSync(out); }
  }
}
function withLock(home, fn) {
  const lock = path.join(directory(home), '.social-hub-migration.lock');
  try { writeSynced(lock, `${process.pid}\n`); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error(`Migration lock exists: ${lock}; confirm the migration process stopped before clearing it`);
    throw error;
  }
  try { return fn(); }
  finally { fs.unlinkSync(lock); }
}
function event(backup, name) {
  const fd = fs.openSync(path.join(backup, 'events.log'), 'a', 0o600);
  try { fs.writeFileSync(fd, `${new Date().toISOString()} ${name}\n`); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}
function preflightLinks(links, strict) {
  for (const step of links) {
    directory(path.dirname(step.file));
    check(linkEquals(step.file, step.before) || (!strict && linkEquals(step.file, step.after)), `Conflicting junction: ${step.file}`);
  }
}
function changeLink(step, reverse) {
  const from = reverse ? step.after : step.before;
  const to = reverse ? step.before : step.after;
  if (linkEquals(step.file, to)) return;
  check(linkEquals(step.file, from), `Junction changed during migration: ${step.file}`);
  if (to === null) fs.unlinkSync(step.file);
  else fs.symlinkSync(to, step.file, WIN ? 'junction' : 'dir');
  syncDir(path.dirname(step.file));
}
function candidateIdentity(p) {
  const s = fs.lstatSync(p, { bigint: true });
  check(s.isDirectory() || (s.isFile() && s.nlink === 1n), `Conflicting candidate data path: ${p}`);
  return `${s.dev}:${s.ino}:${s.birthtimeNs}`;
}

function apply(plan) {
  const backup = fs.mkdtempSync(path.join(plan.roots.qq, '.social-hub-migration-'));
  privateAcl(backup);
  const stage = ensurePrivateDir(path.join(backup, 'staged'));
  ensurePrivateDir(path.join(backup, 'candidate-data'));
  console.log(`Backup: ${backup}`);
  event(backup, 'preparing');
  const identities = {};
  for (const name of plan.data) {
    const staged = path.join(stage, name);
    copyData(path.join(plan.roots.old, name), staged, true);
    identities[name] = candidateIdentity(staged);
  }
  writeSynced(path.join(backup, 'journal.json'), asJson({ ...plan, identities }));
  syncDir(backup);
  event(backup, 'prepared');
  off(plan.roots);
  preflightLinks(plan.links, true);
  for (const profile of plan.profiles) for (const step of profile.files) {
    check(readText(step.file) === step.before, `Profile changed during preparation: ${step.file}`);
  }
  for (const name of DATA) missing(path.join(plan.roots.qq, name));
  event(backup, 'install-started');
  for (const name of plan.data) {
    fs.renameSync(path.join(stage, name), path.join(plan.roots.qq, name));
    event(backup, `installed-data ${name}`);
  }
  syncDir(plan.roots.qq);
  for (const [i, step] of plan.links.entries()) {
    changeLink(step, false);
    event(backup, `set-link ${i}`);
  }
  for (const profile of plan.profiles) for (const step of profile.files) {
    atomicProfileWrite(step.file, step.before, step.after);
    event(backup, `set-profile ${profile.name} ${step.type}`);
  }
  event(backup, 'applied');
  return { status: 'applied', backup };
}

function rollbackPackage(step, current, useBili, vision) {
  const doc = json(current, step.file);
  const before = json(step.before, step.file);
  const after = json(step.after, step.file);
  const changes = [[OLD, NEXT], ...(useBili ? [[BILI_OLD, BILI_NEXT]] : [])];
  if (vision) changes.push([VISION_OLD, VISION_NEXT]);
  for (const [old, next] of changes) {
    const hadOld = membership(before, old, step.file);
    const hasOld = membership(doc, old, step.file);
    const hasNext = membership(doc, next, step.file);
    if (hasOld === hadOld && !hasNext && doc.dependencies[old] === before.dependencies[old]) continue;
    check(!hasOld && hasNext && doc.dependencies[next] === after.dependencies[next], `Conflicting profile bundle entry ${next}: ${step.file}`);
    if (hadOld) replaceBundle(doc, next, old, before.dependencies[old], step.file);
    else {
      delete doc.dependencies[next];
      const list = bundles(doc, step.file);
      list.splice(list.indexOf(next), 1);
    }
  }
  return profileJson(doc, current);
}
function migratedVision(step) {
  return membership(json(step.after, step.file), VISION_NEXT, step.file)
    && !membership(json(step.before, step.file), VISION_NEXT, step.file);
}
function rollbackPatch(step, current, useBili, vision) {
  const p = step.file;
  const before = ownedPatch(patchDoc(step.before, p), p, useBili, vision);
  const after = ownedPatch(patchDoc(step.after, p), p, useBili, vision);
  const parsed = patchDoc(current, p);
  const rows = ownedPatch(parsed, p, useBili, vision);
  check(rows.length === after.length, `Conflicting Bili or vision patch selector: ${p}`);
  const changes = [];
  for (const [i, row] of rows.entries()) {
    if (equal(row, before[i])) continue;
    check(equal(row, after[i]), `Conflicting owned Cordis row ${row.id}: ${p}`);
    changes.push(i);
  }
  return replaceYamlRows(parsed, changes.map(i => rows[i]), changes.map(i => before[i]), p);
}
function rollback(backup, plan) {
  const { roots, profiles, links, data, identities } = plan;
  const archived = directory(path.join(backup, 'candidate-data'));
  const stage = directory(path.join(backup, 'staged'));
  privateAcl(archived, true);
  privateAcl(stage, true);
  off(roots);
  verifyLegacyGlobal(roots);
  preflightLinks(links, false);
  const completedApply = /^\S+ applied$/m.test(readText(path.join(backup, 'events.log')));
  function validData(name, p) {
    if (candidateIdentity(p) === identities[name]) return true;
    if (!completedApply || name !== 'config.json' || p === path.join(stage, name)) return false;
    json(readText(p), p); // The plugin can atomically replace config.json after a completed apply.
    return true;
  }
  const work = [];
  for (const profile of profiles) {
    const vision = migratedVision(profile.files[0]);
    for (const step of profile.files) {
      const current = readText(step.file);
      const merged = step.type === 'package' ? rollbackPackage : rollbackPatch;
      const target = current === step.before || current === step.after ? step.before : merged(step, current, profile.useBili, vision);
      work.push({ step, current, target, name: profile.name });
    }
  }
  for (const name of DATA) {
    const live = path.join(roots.qq, name);
    const spots = [live, path.join(stage, name), path.join(archived, name)].filter(p => stat(p));
    if (data.includes(name)) {
      check(spots.length === 1 && validData(name, spots[0]), `Conflicting candidate data; retain a separate copy before retrying: ${live}`);
    } else {
      check(spots.length <= 1 && spots[0] !== path.join(stage, name), `Conflicting candidate data: ${live}`);
    }
    if (spots[0]) inspectTree(spots[0]);
  }
  event(backup, 'rollback-started');
  for (const { step, current, target, name } of work) {
    atomicProfileWrite(step.file, current, target);
    event(backup, `restore-profile ${name} ${step.type}`);
  }
  for (const [i, step] of [...links].reverse().entries()) {
    changeLink(step, true);
    event(backup, `restore-link ${links.length - 1 - i}`);
  }
  for (const name of DATA) {
    const live = path.join(roots.qq, name);
    const target = path.join(archived, name);
    if (stat(live)) {
      missing(target);
      check(!data.includes(name) || validData(name, live), `Candidate data changed during rollback: ${live}`);
      inspectTree(live);
      privateAcl(live, false, true);
      fs.renameSync(live, target);
      event(backup, `archive-data ${name}`);
    }
  }
  syncDir(roots.qq);
  syncDir(archived);
  event(backup, 'rolled-back');
  return { status: 'rolled-back', backup };
}

function readJournal(backup) {
  const j = json(readText(path.join(backup, 'journal.json')), backup);
  check(j.version === 1 && isMap(j.roots) && Array.isArray(j.profiles) && Array.isArray(j.links)
    && Array.isArray(j.data) && isMap(j.identities), `Invalid migration journal: ${backup}`);
  for (const name of ['home', 'old', 'qq', 'bundle']) directory(j.roots[name]);
  check(samePath(j.roots.qq, path.dirname(backup)) && samePath(j.roots.bundle, path.join(j.roots.qq, 'plugins', OLD))
    && /^\.social-hub-migration-[a-z\d]+$/i.test(path.basename(backup)), `Backup is not in its original candidate root: ${backup}`);
  check(j.data.every(name => DATA.includes(name) && typeof j.identities[name] === 'string'), `Invalid journal data paths: ${backup}`);
  const paths = new Set([NEXT, BILI_NEXT, VISION_NEXT].map(id => path.join(j.roots.home, 'plugins', id)));
  for (const entry of j.profiles) {
    validateName(entry.name);
    const base = path.join(j.roots.home, 'profiles', entry.name);
    const files = ['package.json', 'cordis.patch.yml'];
    check(Array.isArray(entry.files) && entry.files.length === 2 && entry.files.every((step, i) => step.file === path.join(base, files[i])
      && step.type === (i ? 'patch' : 'package') && typeof step.before === 'string' && typeof step.after === 'string'), `Invalid journal profile paths: ${backup}`);
    for (const id of [OLD, NEXT, BILI_NEXT, VISION_NEXT]) paths.add(path.join(base, 'node_modules', id));
  }
  check(j.links.every(step => paths.has(step.file) && (step.before === null || typeof step.before === 'string')
    && (step.after === null || typeof step.after === 'string')), `Invalid journal junction paths: ${backup}`);
  return j;
}
function parseArgs(argv) {
  const [mode, ...args] = argv;
  if (!mode || mode === '--help' || mode === '-h') return { mode: 'help' };
  check(['plan', 'apply', 'rollback'].includes(mode), `Unknown mode: ${mode}`);
  const required = mode === 'rollback' ? ['backup'] : ['dsh-home', 'old-bridge-root', 'bundle-root', 'qq-root', 'profiles'];
  const allowed = new Set(mode === 'plan' ? required : [...required, 'stopped']);
  const opts = Object.create(null);
  for (let i = 0; i < args.length; i++) {
    const key = args[i].slice(2);
    check(args[i].startsWith('--') && allowed.has(key) && !Object.hasOwn(opts, key), `Unexpected or duplicate argument: ${args[i]}`);
    opts[key] = key === 'stopped' ? true : args[++i];
    check(opts[key] && (opts[key] === true || !opts[key].startsWith('--')), `Missing value for --${key}`);
  }
  for (const key of required) check(opts[key], `Missing --${key}`);
  if (mode !== 'plan') check(opts.stopped, 'Stop all DSH clients, bridge and updater, then acknowledge with --stopped');
  return { mode, opts };
}
function main(argv) {
  const { mode, opts } = parseArgs(argv);
  if (mode === 'help') { console.log(HELP.trimEnd()); return; }
  if (mode === 'rollback') {
    const backup = directory(absolute(opts.backup, '--backup'));
    privateAcl(backup, true);
    const plan = readJournal(backup);
    console.log(JSON.stringify(withLock(plan.roots.home, () => rollback(backup, plan))));
    return;
  }
  const plan = makePlan(opts);
  if (mode === 'apply') {
    console.log(JSON.stringify(withLock(plan.roots.home, () => apply(plan))));
    return;
  }
  console.log(JSON.stringify({ status: 'plan', roots: plan.roots, data: plan.data,
    profiles: plan.profiles.map(({ name, useBili, hadVision }) => ({
      name, migrateBili: useBili, vision: hadVision ? 'replace' : 'add',
    })), mcp: [...MCP.keys()] }, null, 2));
}

// Importing the module does not read or write a DSH home.
if (process.argv[1] && samePath(process.argv[1], fileURLToPath(import.meta.url))) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(`Migration refused or interrupted: ${error.message}\nIf apply printed a backup and journal.json exists there, keep clients stopped and use rollback --backup <path> --stopped.`);
    process.exitCode = 1;
  }
}
