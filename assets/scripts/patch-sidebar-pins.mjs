#!/usr/bin/env node
/**
 * Persist the left sidebar's unpinned panel launchers across page reloads.
 *
 * WHY THIS EXISTS
 * ---------------
 * @deepseek-ai/dsh-client-ui-sidebar keeps the user's pin choices in a plain
 * in-memory snapshot store (src/client/panel-pins.ts, createPanelPins). The
 * comment there says it outright: "held in memory until plugin reload". So
 * hiding an entry into 「更多」 works until the page is refreshed, then every
 * panel comes back. This patch reads/writes the unpinned id list in
 * localStorage under `dsh.sidebar.unpinnedPanels`.
 *
 * The package lives inside the global @deepseek-ai/dsh install and is replaced
 * by `npm i -g @deepseek-ai/dsh@...`; the dsh-upgrade skill re-applies this
 * script after an upgrade (registered in its PATCHES list).
 *
 * DESIGN
 * ------
 * - Resolves the install from `command -v dsh` (or --path), never a hardcoded
 *   nvm prefix.
 * - Patches only the two files that carry the behavior: the readable TS source
 *   and the compiled client bundle the browser actually runs.
 * - Idempotent: a second run reports "already patched".
 * - `--restore` copies the first-apply backups back.
 * - `--dry-run` reports without writing.
 *
 * USAGE
 *   node patch-sidebar-pins.mjs                 # apply / verify
 *   node patch-sidebar-pins.mjs --dry-run       # report only
 *   node patch-sidebar-pins.mjs --restore       # undo using this script's backups
 *   node patch-sidebar-pins.mjs --path <dir>    # explicit dsh package root or sidebar package root
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const MARK = 'dsh-persist-panel-pins'
const PKG_NAME = '@deepseek-ai/dsh-client-ui-sidebar'
const SRC = 'src/client/panel-pins.ts'
const LIB = 'lib/client.js'
const BAK = '.prepatch-sidebar-pins'
const STORAGE_KEY = 'dsh.sidebar.unpinnedPanels'

// ---------- locate the active dsh ----------
function resolveDshRoot(explicit) {
  if (explicit !== undefined) return explicit
  let bin
  try {
    bin = execFileSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim()
  } catch {
    throw new Error('dsh is not on PATH; pass --path <dsh package root>')
  }
  const real = execFileSync('readlink', ['-f', bin], { encoding: 'utf8' }).trim()
  const marker = '/lib/node_modules/'
  const at = real.indexOf(marker)
  if (at < 0) throw new Error(`cannot derive package root from ${real}`)
  return join(real.slice(0, at + marker.length), '@deepseek-ai/dsh')
}

function resolvePackageRoot() {
  const dshRoot = resolveDshRoot(explicitPath)
  const candidates = [
    join(dshRoot, 'node_modules', PKG_NAME),   // nested (global install)
    join(dshRoot, '..', '..', PKG_NAME),       // hoisted sibling
    dshRoot,                                   // --path was the package itself
  ]
  for (const c of candidates) {
    if (!existsSync(join(c, 'package.json'))) continue
    try {
      if (JSON.parse(readFileSync(join(c, 'package.json'), 'utf8')).name === PKG_NAME) return c
    } catch { /* try next */ }
  }
  throw new Error(`cannot locate ${PKG_NAME} from ${dshRoot}`)
}

// ---------- helpers ----------
let failed = 0
const ok = m => console.log(`  ok    ${m}`)
const warn = m => console.log(`  warn  ${m}`)
const bad = m => { failed++; console.log(`  FAIL  ${m}`) }

function backup(path) {
  const to = path + BAK
  if (!existsSync(to)) { copyFileSync(path, to); ok(`backed up ${to.split('/').slice(-1)[0]}`) }
  return to
}

// ---------- readable source patch ----------
const SRC_HELPERS = `/* ${MARK} */
/** Browser-local storage key of the unpinned panel ids. */
export const PANEL_PINS_STORAGE_KEY = '${STORAGE_KEY}'

/** Load the unpinned panel ids; absent or unreadable storage opens every launcher. */
function loadPanelPins(): readonly string[] {
  try {
    if (typeof localStorage === 'undefined') return NO_PANELS
    const raw = localStorage.getItem(PANEL_PINS_STORAGE_KEY)
    if (raw === null) return NO_PANELS
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return NO_PANELS
    const ids = [...new Set(parsed.filter((entry): entry is string => typeof entry === 'string' && entry !== FIXED_PANEL_ID))]
    return ids.length === 0 ? NO_PANELS : Object.freeze(ids)
  } catch {
    return NO_PANELS
  }
}

/** Write the unpinned panel ids, dropping the key when every launcher is pinned. */
function savePanelPins(unpinned: readonly string[]): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (unpinned.length === 0) localStorage.removeItem(PANEL_PINS_STORAGE_KEY)
    else localStorage.setItem(PANEL_PINS_STORAGE_KEY, JSON.stringify(unpinned))
  } catch {
    // Storage may be blocked or full; the in-memory choice still applies.
  }
}
`

function patchSource(root, dry) {
  const path = join(root, SRC)
  if (!existsSync(path)) { bad(`missing ${SRC}`); return }
  let src = readFileSync(path, 'utf8')
  if (src.includes(MARK)) { ok(`${SRC} already patched`); return }

  const noPanels = 'const NO_PANELS: readonly string[] = []\n'
  const loadDecl = 'const store = createSnapshotStore<{ readonly unpinned: readonly string[] }>({ unpinned: NO_PANELS })'
  const setDecl = 'store.set({ unpinned: pinned ? current.filter(entry => entry !== id) : [...current, id] })'
  if (!src.includes(noPanels)) { bad(`${SRC}: NO_PANELS declaration not found (upstream changed?)`); return }
  if (!src.includes(loadDecl)) { bad(`${SRC}: createSnapshotStore call not found (upstream changed?)`); return }
  if (!src.includes(setDecl)) { bad(`${SRC}: setPinned store.set call not found (upstream changed?)`); return }

  src = src.replace(
    '/** In-memory pin choices for the global panel launchers. */',
    '/** Pin choices for the global panel launchers, persisted in this browser. */',
  )
  src = src.replace(
    '/**\n * Create the in-memory panel pin list; the snapshot keeps its reference until the list changes.',
    '/**\n * Load the persisted panel pin list; the snapshot keeps its reference until the list changes.',
  )
  src = src.replace(noPanels, noPanels + '\n' + SRC_HELPERS)
  src = src.replace(loadDecl, loadDecl.replace('{ unpinned: NO_PANELS }', '{ unpinned: loadPanelPins() }'))
  src = src.replace(setDecl, 'const next = pinned ? current.filter(entry => entry !== id) : [...current, id]\n      savePanelPins(next)\n      store.set({ unpinned: next })')

  if (!src.includes(MARK) || !src.includes('loadPanelPins()') || !src.includes('savePanelPins(next)')) {
    bad(`${SRC}: patch did not land as expected`)
    return
  }
  if (dry) { ok(`${SRC}: would patch`); return }
  backup(path)
  writeFileSync(path, src)
  ok(`${SRC} patched`)
}

// ---------- runtime bundle patch ----------
const START_ANCHOR = 'const NO_PANELS=[];function createPanelPins(){const store=(0,_deepseek_ai_dsh_client_store.createSnapshotStore)({unpinned:NO_PANELS});'
const START_REPLACE = 'const NO_PANELS=[];const PANEL_PINS_STORAGE_KEY=`' + STORAGE_KEY + '`;/* ' + MARK + ' */'
  + 'function loadPanelPins(){try{if(typeof localStorage===`undefined`)return NO_PANELS;'
  + 'const raw=localStorage.getItem(PANEL_PINS_STORAGE_KEY);if(raw===null)return NO_PANELS;'
  + 'const parsed=JSON.parse(raw);if(!Array.isArray(parsed))return NO_PANELS;'
  + 'const ids=[...new Set(parsed.filter(entry=>typeof entry===`string`&&entry!==`plugins`))];'
  + 'return ids.length===0?NO_PANELS:Object.freeze(ids)}catch{return NO_PANELS}}'
  + 'function savePanelPins(unpinned){try{if(typeof localStorage===`undefined`)return;'
  + 'if(unpinned.length===0)localStorage.removeItem(PANEL_PINS_STORAGE_KEY);'
  + 'else localStorage.setItem(PANEL_PINS_STORAGE_KEY,JSON.stringify(unpinned))}catch{}}'
  + 'function createPanelPins(){const store=(0,_deepseek_ai_dsh_client_store.createSnapshotStore)({unpinned:loadPanelPins()});'
const SET_ANCHOR = 'store.set({unpinned:pinned?current.filter(entry=>entry!==id):[...current,id]})'
const SET_REPLACE = 'const next=pinned?current.filter(entry=>entry!==id):[...current,id];savePanelPins(next);store.set({unpinned:next})'

function patchBundle(root, dry) {
  const path = join(root, LIB)
  if (!existsSync(path)) { bad(`missing ${LIB}`); return }
  let js = readFileSync(path, 'utf8')
  if (js.includes(MARK)) { ok(`${LIB} already patched`); return }

  if (!js.includes(START_ANCHOR)) { bad(`${LIB}: createPanelPins literal not found (upstream changed?)`); return }
  if (!js.includes(SET_ANCHOR)) { bad(`${LIB}: setPinned store.set literal not found (upstream changed?)`); return }

  js = js.replace(START_ANCHOR, START_REPLACE)
  js = js.replace(SET_ANCHOR, SET_REPLACE)
  if (!js.includes(MARK) || js.split('function loadPanelPins()').length !== 2) {
    bad(`${LIB}: patch did not land as expected`)
    return
  }
  if (dry) { ok(`${LIB}: would patch`); return }
  backup(path)
  writeFileSync(path, js)
  try {
    execFileSync('node', ['--check', path], { stdio: 'pipe' })
    ok(`${LIB} patched and syntax-checked`)
  } catch (e) {
    bad(`${LIB} written but fails \`node --check\`; restore with --restore`)
    console.log(String(e.stderr ?? e).slice(0, 400))
  }
}

// ---------- verify / restore ----------
function verify(root) {
  for (const [rel, label] of [[SRC, 'source'], [LIB, 'runtime bundle']]) {
    const path = join(root, rel)
    if (!existsSync(path)) { bad(`${rel} missing`); continue }
    if (readFileSync(path, 'utf8').includes(MARK)) ok(`${label} carries the fix`)
    else bad(`${label} does NOT carry the fix`)
  }
  const bundle = join(root, LIB)
  if (existsSync(bundle)) {
    try { execFileSync('node', ['--check', bundle], { stdio: 'pipe' }); ok('bundle syntax valid') }
    catch { bad('bundle syntax INVALID') }
  }
}

function restore(root) {
  for (const rel of [SRC, LIB]) {
    const path = join(root, rel), bak = path + BAK
    if (!existsSync(bak)) { warn(`no backup for ${rel} (skipped)`); continue }
    copyFileSync(bak, path)
    ok(`restored ${rel}`)
  }
}

// ---------- main ----------
const argv = process.argv.slice(2)
const dry = argv.includes('--dry-run')
const doRestore = argv.includes('--restore')
const pathIdx = argv.indexOf('--path')
const explicitPath = pathIdx >= 0 ? argv[pathIdx + 1] : undefined

const root = resolvePackageRoot()
console.log(`sidebar pkg : ${root}`)
try {
  console.log(`dsh version : ${JSON.parse(readFileSync(join(resolveDshRoot(explicitPath), 'package.json'), 'utf8')).version}`)
} catch { /* version is informational */ }
console.log('')

if (doRestore) {
  console.log('restore:')
  restore(root)
} else {
  console.log(dry ? 'dry run (nothing written):' : 'apply:')
  patchSource(root, dry)
  patchBundle(root, dry)
  if (!dry) { console.log('\nverify:'); verify(root) }
}

console.log('')
if (failed > 0) {
  console.log(`${failed} check(s) failed.`)
  if (!dry) console.log('The upstream layout may have changed — inspect the files before retrying.')
  process.exit(1)
}
console.log(dry ? 'dry run clean.' : 'all good. Restart the DSH host (or wait for HMR) and reload the page to pick up the bundle.')
