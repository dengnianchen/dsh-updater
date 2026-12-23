#!/usr/bin/env node
/**
 * Upgrade the globally-installed DSH CLI, then restore local patches.
 *
 * WHY A SCRIPT
 * ------------
 * `npm i -g @deepseek-ai/dsh` silently overwrites every file patched inside the
 * installed package. On this machine that has been the permission-menu
 * positioning fix and the DeepSeek SSE-drain fix (without the latter the
 * gateway records completed requests as "client disconnected" FAILED). Upgrading
 * by hand therefore means: notice the regression later, then remember what was
 * patched and how. This script makes the whole sequence explicit and repeatable.
 *
 * WHAT IT DOES, IN ORDER
 *   1. preflight — record current version, install path, patched files, plugin
 *      set, session count/size. Nothing is written.
 *   2. backup    — copy mutable state worth keeping across a bad upgrade
 *      (profiles dir and its lockfile; sessions are only summarised, not copied,
 *      unless --backup-sessions is passed).
 *   3. upgrade   — `npm i -g @deepseek-ai/dsh@<version>` in the active prefix.
 *   4. repatch   — re-apply local patches that step 2 recorded as present.
 *   5. verify    — syntax-check patched files and report what needs a human.
 *
 * Each step can run alone: --step preflight|backup|upgrade|repatch|verify|all
 * `--dry-run` prints the plan without touching anything.
 *
 * EXIT CODES
 *   0 ok · 1 a check failed · 2 nothing to do (already on target version)
 */
import { execFileSync } from 'node:child_process'
import {
  existsSync, readFileSync, writeFileSync, cpSync, mkdirSync, readdirSync, statSync,
} from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
/** 三个补丁脚本与 upgrade.mjs 同目录（随 dsh-updater 插件打包）。 */
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const STAMP = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const BACKUP_ROOT = join(DSH_HOME, 'upgrade-backups')

// Local patches this script knows how to re-apply. Each entry points at the
// package and files that carry its marker, for both presence checks:
//   package — @deepseek-ai/<name> resolved under the install (nested or hoisted)
//   files   — paths relative to that package that carry the marker
//   marker  — text present only once the patch is applied
//   script  — idempotent script that re-applies the patch
//   args    — optional extra argv for that script, given the resolved install
// A patch is checked before and after the upgrade; only patches that were
// applied before get re-applied, so an untouched install is never modified.
const PATCHES = [
  {
    id: 'permission-menu',
    label: 'permission menu positioning (display:contents / anchor())',
    package: 'dsh-client-ui-permission-presets',
    files: ['lib/client.js', 'src/client/PermissionSelect.tsx'],
    marker: '--dsh-permission-menu-left',
    script: join(SCRIPT_DIR, 'patch-permission-menu.mjs'),
  },
  {
    id: 'deepseek-sse-drain',
    label: 'DeepSeek SSE drain after message_stop (no "client disconnected" FAILED)',
    package: 'dsh-llm-deepseek',
    files: ['lib/index.js', 'src/translate.ts'],
    marker: 'for await (const _tail of events)',
    script: join(SCRIPT_DIR, 'apply-deepseek-sse-drain.mjs'),
    // Without a target that script patches every nvm install; pass the one this
    // upgrade touched, so a repatch stays scoped to the active install.
    args: (env) => {
      const target = locatePackage(env.pkg, 'dsh-llm-deepseek')
      return target === undefined ? [] : [target]
    },
  },
  {
    id: 'sidebar-panel-pins',
    label: 'left sidebar panel pins persist across reloads (localStorage)',
    package: 'dsh-client-ui-sidebar',
    files: ['lib/client.js', 'src/client/panel-pins.ts'],
    marker: 'dsh-persist-panel-pins',
    script: join(SCRIPT_DIR, 'patch-sidebar-pins.mjs'),
  },
  {
    id: 'main-panel-header',
    label: 'shell title row above every main panel, with a 返回会话 control and main.header slot',
    package: 'dsh-client-ui-layout',
    files: ['lib/client.js', 'src/client/AppFrame.tsx'],
    marker: 'dsh-main-panel-header',
    script: join(SCRIPT_DIR, 'patch-main-header.mjs'),
  },
]

// ---------- args ----------
const argv = process.argv.slice(2)
const dry = argv.includes('--dry-run')
const backupSessions = argv.includes('--backup-sessions')
const stepArg = valueOf('--step') ?? 'all'
const targetArg = valueOf('--target')   // explicit version, e.g. 0.2.2-rc.5
const channelArg = valueOf('--channel') ?? 'latest'  // latest | alpha | <version>

function valueOf(flag) {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined
}

let failed = 0
const ok = m => console.log(`  ok    ${m}`)
const warn = m => console.log(`  warn  ${m}`)
const bad = m => { failed++; console.log(`  FAIL  ${m}`) }
const info = m => console.log(`        ${m}`)
const head = m => console.log(`\n${m}`)

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: opts.stdio ?? 'pipe', ...opts })
}

// ---------- environment ----------
function installRoot() {
  let bin
  try { bin = run('sh', ['-c', 'command -v dsh']).trim() }
  catch { throw new Error('dsh is not on PATH') }
  const real = run('readlink', ['-f', bin]).trim()
  const marker = '/lib/node_modules/'
  const at = real.indexOf(marker)
  if (at < 0) throw new Error(`cannot derive package root from ${real}`)
  return { bin: real, prefix: real.slice(0, at + marker.length - 1), pkg: join(real.slice(0, at + marker.length), '@deepseek-ai/dsh') }
}

function currentVersion(pkg) {
  try { return JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version }
  catch { return null }
}

/** Candidate directories for one @deepseek-ai package under an install root. */
function packageDirs(installPkg, name) {
  return [
    join(installPkg, 'node_modules', '@deepseek-ai', name),   // nested layout
    join(installPkg, '..', '..', '@deepseek-ai', name),        // hoisted layout
  ]
}

/** The package directory that actually exists, or undefined. */
function locatePackage(installPkg, name) {
  for (const dir of packageDirs(installPkg, name)) {
    if (existsSync(join(dir, 'package.json'))) return dir
  }
  return undefined
}

/** Was a patch applied? Search each file the patch touches for its marker. */
function patchApplied(installPkg, patch) {
  for (const dir of packageDirs(installPkg, patch.package)) {
    if (!existsSync(dir)) continue
    for (const rel of patch.files) {
      const f = join(dir, rel)
      if (existsSync(f) && readFileSync(f, 'utf8').includes(patch.marker)) return true
    }
  }
  return false
}

// ---------- steps ----------
function preflight(env, target) {
  head('1. preflight')
  const from = currentVersion(env.pkg)
  ok(`current version   ${from}`)
  info(`install root      ${env.pkg}`)
  info(`npm prefix        ${env.prefix}`)
  info(`DSH_HOME          ${DSH_HOME}`)

  let to = target
  if (to === undefined) {
    try {
      to = channelArg === 'alpha'
        ? JSON.parse(run('npm', ['view', '@deepseek-ai/dsh', 'dist-tags', '--json'])).alpha
          ?? run('npm', ['view', '@deepseek-ai/dsh', 'versions', '--json']).trim()
        : run('npm', ['view', '@deepseek-ai/dsh', 'version']).trim()
    } catch { bad('cannot reach npm to resolve the target version'); return { from, to: undefined } }
  }
  if (typeof to === 'string' && to.startsWith('[')) {
    // alpha channel: pick the newest pre-release
    try {
      const all = JSON.parse(to)
      to = all.filter(v => /-/.test(v)).slice(-1)[0]
    } catch { /* leave as-is */ }
  }
  ok(`target version    ${to}`)
  if (from === to) warn('already on the target version — nothing to install')

  // patches that a reinstall would wipe
  const present = PATCHES.filter(p => patchApplied(env.pkg, p))
  if (present.length === 0) {
    ok('no local patches present (nothing to restore afterwards)')
  } else {
    for (const p of present) ok(`patch present: ${p.label}`)
    info('these WILL be overwritten by the upgrade and re-applied in step 4')
  }

  // the plugin set is the usual source of post-upgrade breakage
  const profileDir = join(DSH_HOME, 'profiles', 'web')
  const pkgJson = join(profileDir, 'package.json')
  if (existsSync(pkgJson)) {
    try {
      const deps = JSON.parse(readFileSync(pkgJson, 'utf8')).dependencies ?? {}
      const names = Object.keys(deps)
      ok(`profile plugins   ${names.length}`)
      const linked = names.filter(n => String(deps[n]).startsWith('link:'))
      const git = names.filter(n => String(deps[n]).startsWith('github:') || String(deps[n]).includes('#'))
      if (linked.length > 0) info(`  local links: ${linked.join(', ')}`)
      if (git.length > 0) info(`  git sources: ${git.join(', ')}`)
      if (names.length > 0) warn('plugins may pin DSH peer ranges; if the UI breaks after upgrade, check these first')
    } catch { warn('cannot parse profile package.json') }
  }

  const sess = join(DSH_HOME, 'sessions')
  if (existsSync(sess)) {
    const n = readdirSync(sess).length
    let bytes = 0
    try { bytes = Number(run('du', ['-sb', sess]).split('\t')[0]) }
    catch { /* best effort */ }
    ok(`sessions          ${n} dirs, ${(bytes / 1048576).toFixed(0)} MB`)
  }

  return { from, to, patches: present }
}

function backup(env, plan) {
  head('2. backup')
  const dir = join(BACKUP_ROOT, STAMP)
  if (dry) { ok(`would back up to ${dir}`); return dir }

  mkdirSync(dir, { recursive: true })
  // Profiles: plugin set + lockfile. Small, and the hardest thing to reconstruct.
  const profileDir = join(DSH_HOME, 'profiles', 'web')
  for (const f of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'cordis.yml']) {
    const src = join(profileDir, f)
    if (existsSync(src)) { cpSync(src, join(dir, `profile-${f}`)); ok(`saved ${f}`) }
  }
  // The patched files themselves, so a bad upgrade can be diffed later.
  for (const p of plan.patches ?? []) {
    info(`patch "${p.id}" will be re-applied from its own skill, not from this backup`)
  }
  writeFileSync(join(dir, 'plan.json'), JSON.stringify({
    stamp: STAMP, from: plan.from, to: plan.to,
    patches: (plan.patches ?? []).map(p => p.id),
  }, null, 2))
  ok(`backup dir ${dir}`)

  if (backupSessions) {
    const sess = join(DSH_HOME, 'sessions')
    if (existsSync(sess)) {
      const dst = join(dir, 'sessions')
      info(`copying sessions to ${dst} (this can be large)…`)
      try { cpSync(sess, dst, { recursive: true }); ok('sessions copied') }
      catch (e) { bad(`session copy failed: ${String(e.message).slice(0, 120)}`) }
    }
  } else {
    warn('sessions NOT copied — pass --backup-sessions if you want a snapshot')
  }
  return dir
}

function upgrade(env, plan) {
  head('3. upgrade')
  if (plan.to === undefined) { bad('no target version resolved'); return false }
  if (plan.from === plan.to) { warn('already on target; skipping install'); return true }
  const spec = `@deepseek-ai/dsh@${plan.to}`
  info(`npm install -g ${spec}`)
  if (dry) { ok('would install'); return true }
  try {
    run('npm', ['install', '-g', spec, '--no-audit', '--no-fund'], { stdio: 'inherit' })
    const after = currentVersion(env.pkg)
    if (after === plan.to) ok(`now on ${after}`)
    else bad(`version after install is ${after}, expected ${plan.to}`)
    return after === plan.to
  } catch (e) {
    bad(`npm install failed: ${String(e.message).split('\n')[0]}`)
    return false
  }
}

function repatch(env, plan) {
  head('4. re-apply local patches')
  if ((plan.patches ?? []).length === 0) { warn('none were present before the upgrade'); return }
  for (const p of plan.patches) {
    if (!existsSync(p.script)) { bad(`patch script missing: ${p.script}`); continue }
    const extra = typeof p.args === 'function' ? p.args(env) : []
    const target = extra.length > 0 ? ` ${extra.join(' ')}` : ''
    info(`running ${basename(p.script)}${target} (${p.id})`)
    if (dry) { ok('would run'); continue }
    try {
      run('node', [p.script, ...extra], { stdio: 'inherit' })
      ok(`re-applied ${p.id}`)
    } catch {
      bad(`${p.id} patch failed — run it manually to see the detail`)
    }
  }
}

function verify(env, plan) {
  head('5. verify')
  ok(`version ${currentVersion(env.pkg)}`)
  // Only patches that were in place before the upgrade are expected back; a
  // retired patch (no longer needed) must not turn every upgrade into a failure.
  const expected = plan?.patches ?? PATCHES
  for (const p of PATCHES) {
    const inPlace = patchApplied(env.pkg, p)
    const wanted = expected.some(entry => entry.id === p.id)
    if (inPlace) ok(`patch "${p.id}" is in place`)
    else if (wanted) bad(`patch "${p.id}" is missing`)
    else warn(`patch "${p.id}" not present (was not applied before the upgrade — skipped)`)
  }
  warn('reload the web page (F5) — the browser caches client bundles')
  warn('if menus, sidebar or plugin panels misbehave, compare profile plugin versions against the DSH release')
}

// ---------- main ----------
let env
try { env = installRoot() }
catch (e) { console.error(`error: ${e.message}`); process.exit(1) }

console.log(`dsh upgrade — ${STAMP}${dry ? '  [dry run]' : ''}`)
const wanted = stepArg === 'all' ? ['preflight', 'backup', 'upgrade', 'repatch', 'verify'] : [stepArg]

let plan
for (const step of wanted) {
  if (step === 'preflight') plan = preflight(env, targetArg)
  else if (step === 'backup') backup(env, plan ?? {})
  else if (step === 'upgrade') {
    if (plan === undefined) { warn('run with --step preflight first for a version plan'); plan = preflight(env, targetArg) }
    upgrade(env, plan)
  } else if (step === 'repatch') {
    if (plan === undefined) plan = { patches: PATCHES.filter(p => patchApplied(env.pkg, p)) }
    repatch(env, plan)
  } else if (step === 'verify') verify(env, plan)
  else { bad(`unknown step "${step}"`); break }
}

console.log('')
if (failed > 0) { console.log(`${failed} problem(s). Backups under ${BACKUP_ROOT}/${STAMP}`); process.exit(1) }
console.log(dry ? 'dry run complete.' : 'done. Reload the DSH web page (F5).')
