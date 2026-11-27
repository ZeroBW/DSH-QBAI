/** Offline verification for the existing modlens bundle and its resolved Node dependencies. */
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

const lock = readJson(new URL('./modlens-lock.json', import.meta.url))

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function resolvedVersion(require, name) {
  // The installed dependency may not export its package.json.
  let dir = dirname(realpathSync(require.resolve(name)))
  while (true) {
    let manifest
    try { manifest = readJson(join(dir, 'package.json')) } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    if (manifest?.name === name) return manifest.version
    const parent = dirname(dir)
    if (dir === parent) throw new Error(`No manifest for resolved dependency ${name}`)
    dir = parent
  }
}

/**
 * Check an enabled modlens bundle without importing its code or launching the vision provider.
 * @param {string} profileDir Existing DSH profile directory.
 * @param {string} profileName Name of the DSH profile being migrated.
 * @returns {boolean} Whether this profile has an enabled, matching modlens bundle.
 */
export function verifyModlensProfile(profileDir, profileName) {
  const root = resolve(profileDir)
  const manifest = readJson(join(root, 'package.json'))
  if (!manifest.dsh?.profile?.bundles?.includes(lock.package)) return false
  const pin = Object.hasOwn(lock.profiles, profileName) ? lock.profiles[profileName] : undefined
  if (!pin) throw new Error(`No ${lock.package} pin for profile ${profileName}`)
  if (manifest.dependencies?.[lock.package] !== pin.version) {
    throw new Error(`${profileName}: declare ${lock.package} at exactly ${pin.version}`)
  }
  const file = realpathSync(join(root, 'node_modules', lock.package, 'package.json'))
  const installed = readJson(file)
  if (installed.name !== lock.package) throw new Error(`${profileName}: expected installed package ${lock.package}, found ${installed.name}`)
  const check = (name, expected, actual) => {
    if (actual !== expected) throw new Error(`${profileName}: expected ${name}@${expected}, found ${actual}`)
  }
  check(lock.package, pin.version, installed.version)
  const require = createRequire(file)
  for (const [name, expected] of Object.entries(pin.dependencies)) {
    check(name, expected, resolvedVersion(require, name))
  }
  return true
}
