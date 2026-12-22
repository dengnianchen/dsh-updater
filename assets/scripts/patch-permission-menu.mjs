#!/usr/bin/env node
/**
 * Repatch the DSH permission-menu positioning fix after an upgrade.
 *
 * WHY THIS EXISTS
 * ---------------
 * Upstream dsh places each composer slot inside a `display: contents` wrapper.
 * That wrapper generates no box, so `anchor()` in Menu.module.css cannot resolve
 * against the permission trigger and the portaled menu card falls back to its
 * initial insets — it lands in a viewport corner (or off-screen entirely)
 * instead of above its chip. Symptom tracks window height, so it looks random.
 *
 * The fix measures the trigger itself and overrides the portaled card's edges.
 * It lives in two files of @deepseek-ai/dsh-client-ui-permission-presets, which
 * every `npm i -g @deepseek-ai/dsh` replaces. Hence this script.
 *
 * DESIGN
 * ------
 * - Resolves the install from `which dsh`, not a hardcoded node/nvm version
 *   (this machine has two nvm prefixes; only the active one matters).
 * - Never assumes CSS-module hash prefixes or exact upstream text: it probes
 *   the real files and reports precisely what it could not find.
 * - Idempotent: re-running on a patched tree reports "already patched".
 * - `--restore` reverses it using the backups written on first apply.
 * - `--dry-run` shows the plan and changes nothing.
 *
 * USAGE
 *   node patch.mjs                 # apply / verify
 *   node patch.mjs --dry-run       # report only
 *   node patch.mjs --restore       # undo using this script's backups
 *   node patch.mjs --path <dir>    # explicit dsh package root
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

const MARK = '--dsh-permission-menu-left'
const CSS_CLASS = 'menuAnchored'

// ---------- locate the active dsh ----------
function resolveDshRoot(explicit) {
  if (explicit !== undefined) return explicit
  let bin
  try {
    bin = execFileSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim()
  } catch {
    throw new Error('dsh is not on PATH; pass --path <dsh package root>')
  }
  // .../lib/node_modules/@deepseek-ai/dsh/lib/bin.js  ->  .../@deepseek-ai/dsh
  const real = execFileSync('readlink', ['-f', bin], { encoding: 'utf8' }).trim()
  const marker = '/lib/node_modules/'
  const at = real.indexOf(marker)
  if (at < 0) throw new Error(`cannot derive package root from ${real}`)
  return join(real.slice(0, at + marker.length), '@deepseek-ai/dsh')
}

const PKG_NAME = '@deepseek-ai/dsh-client-ui-permission-presets'
const SRC_TSX = 'src/client/PermissionSelect.tsx'
const SRC_CSS = 'src/client/PermissionSelect.module.css'
const LIB_JS = 'lib/client.js'
const BAK = '.prepatch'

// ---------- the source patch (readable form) ----------
const TSX_IMPORT_FROM = "import { useEffect, useState } from 'react'"
const TSX_IMPORT_TO = "import { useEffect, useLayoutEffect, useRef, useState } from 'react'"

const TSX_HOOK = `  /*
   * Composer slots are wrapped in \`display: contents\`, which generates no box,
   * so CSS \`anchor()\` cannot resolve against this trigger and the portaled menu
   * card falls back to viewport-corner insets. Measure the trigger instead and
   * publish the result for the card's override class.
   */
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    if (!open) return
    const root = document.documentElement
    const measure = (): void => {
      const el = triggerRef.current
      if (el === null) return
      const rect = el.getBoundingClientRect()
      /* \`bottom\` is measured from the viewport edge so the card grows upward
         and a short window truncates the list, not the anchor gap. The card is
         portaled to body, so the variables go on the document element. */
      root.style.setProperty('--dsh-permission-menu-bottom', \`\${window.innerHeight - rect.top + 4}px\`)
      root.style.setProperty('--dsh-permission-menu-left', \`\${rect.left}px\`)
    }
    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
      root.style.removeProperty('--dsh-permission-menu-bottom')
      root.style.removeProperty('--dsh-permission-menu-left')
    }
  }, [open])
`

// The hook must follow `open`'s declaration or React throws
// "Cannot access 'open' before initialization" and the whole chip disappears.
const TSX_OPEN_DECL = '  const [open, setOpen] = useState(false)\n'

const CSS_BLOCK = `
/*
 * Positioning override for the portaled permission menu.
 *
 * Menu.module.css places the card with \`anchor()\`, which does not resolve when
 * the trigger sits inside a \`display: contents\` slot. PermissionSelect measures
 * the trigger and publishes the result on the document element; these
 * declarations are not anchor-based, so they win.
 *
 * \`!important\` is required: .portal comes from another module's sheet with
 * equal specificity and stylesheet load order is not guaranteed.
 */
.${CSS_CLASS} {
  top: auto !important;
  bottom: var(--dsh-permission-menu-bottom, 12px) !important;
  left: var(--dsh-permission-menu-left, 12px) !important;
  right: auto !important;
  justify-self: auto !important;
  align-self: auto !important;
}
`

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

/** Probe the CSS-module prefix actually in use, e.g. "iWlSmW_". */
function modulePrefix(js) {
  const m = js.match(/([A-Za-z0-9_-]+)_triggerIcon/)
  return m === null ? null : m[1] + '_'
}

// ---------- patch: source .tsx ----------
function patchTsx(root, dry) {
  const path = join(root, SRC_TSX)
  if (!existsSync(path)) { bad(`missing ${SRC_TSX}`); return }
  let src = readFileSync(path, 'utf8')

  if (src.includes(MARK)) { ok('PermissionSelect.tsx already patched'); return }

  if (!src.includes(TSX_IMPORT_FROM)) { bad(`${SRC_TSX}: import line not found (upstream changed?)`); return }
  if (!src.includes(TSX_OPEN_DECL)) { bad(`${SRC_TSX}: \`const [open, setOpen] = useState(false)\` not found`); return }
  const anchorProp = '        portal\n'
  if (!src.includes(anchorProp)) { bad(`${SRC_TSX}: \`portal\` prop line not found`); return }
  const btnOpen = '          <button\n'
  if (!src.includes(btnOpen)) { bad(`${SRC_TSX}: anchor <button> not found`); return }

  src = src.replace(TSX_IMPORT_FROM, TSX_IMPORT_TO)
  src = src.replace(TSX_OPEN_DECL, TSX_OPEN_DECL + TSX_HOOK)      // after `open`
  src = src.replace(anchorProp, '        portal\n        listClassName={css.menuAnchored}\n')
  src = src.replace(btnOpen, '          <button\n            ref={triggerRef}\n')

  if (dry) { ok(`${SRC_TSX}: would patch`); return }
  backup(path)
  writeFileSync(path, src)
  ok(`${SRC_TSX} patched`)
}

// ---------- patch: source .css ----------
function patchCss(root, dry) {
  const path = join(root, SRC_CSS)
  if (!existsSync(path)) { bad(`missing ${SRC_CSS}`); return }
  const css = readFileSync(path, 'utf8')
  if (css.includes(`.${CSS_CLASS}`)) { ok('PermissionSelect.module.css already patched'); return }
  if (dry) { ok(`${SRC_CSS}: would append .${CSS_CLASS}`); return }
  backup(path)
  writeFileSync(path, css.trimEnd() + '\n' + CSS_BLOCK)
  ok(`${SRC_CSS} patched`)
}

// ---------- patch: runtime bundle ----------
function patchBundle(root, dry) {
  const path = join(root, LIB_JS)
  if (!existsSync(path)) { bad(`missing ${LIB_JS}`); return }
  let js = readFileSync(path, 'utf8')

  if (js.includes(MARK)) { ok('lib/client.js already patched'); return }

  const pfx = modulePrefix(js)
  if (pfx === null) { bad(`${LIB_JS}: cannot detect CSS-module prefix`); return }

  // 1) inject the override class into the inline CSS string.
  //    Anchor on the rule itself, never on what follows it: the bundle wraps
  //    stylesheets differently across releases (a bare template literal in
  //    0.2.2-rc.5, a `text:context=>\`...\`` builder in 0.2.3-alpha), but the
  //    `.foo_chevronOpen{transform:rotate(180deg)}` rule body is stable.
  const rule = `.${pfx}chevronOpen{transform:rotate(180deg)}`
  if (!js.includes(rule)) { bad(`${LIB_JS}: CSS rule \`${pfx}chevronOpen\` not found`); return }
  const inline = `.${pfx}${CSS_CLASS}{top:auto!important;bottom:var(--dsh-permission-menu-bottom,12px)!important;`
    + `left:var(--dsh-permission-menu-left,12px)!important;right:auto!important;`
    + `justify-self:auto!important;align-self:auto!important}`
  js = js.replace(rule, rule + inline)

  // 2) export the class from the CSS-module object
  const expAnchor = `"chevronOpen":\`${pfx}chevronOpen\``
  if (!js.includes(expAnchor)) { bad(`${LIB_JS}: CSS-module export map not found`); return }
  js = js.replace(expAnchor, `${expAnchor},"${CSS_CLASS}":\`${pfx}${CSS_CLASS}\``)

  // 3) component: ref + measured insets, inserted AFTER the open declaration
  const openDecl = 'const[open,setOpen]=(0,react.useState)(false);'
  if (!js.includes(openDecl)) { bad(`${LIB_JS}: open state declaration not found (TDZ risk)`); return }
  const hook = 'const triggerRef=(0,react.useRef)(null);'
    + '(0,react.useLayoutEffect)(()=>{if(!open)return;const root=document.documentElement;'
    + 'const measure=()=>{const el=triggerRef.current;if(el===null)return;const rect=el.getBoundingClientRect();'
    + 'root.style.setProperty(`--dsh-permission-menu-bottom`,`${window.innerHeight-rect.top+4}px`);'
    + 'root.style.setProperty(`--dsh-permission-menu-left`,`${rect.left}px`)};'
    + 'measure();window.addEventListener(`resize`,measure);window.addEventListener(`scroll`,measure,true);'
    + 'return()=>{window.removeEventListener(`resize`,measure);window.removeEventListener(`scroll`,measure,true);'
    + 'root.style.removeProperty(`--dsh-permission-menu-bottom`);root.style.removeProperty(`--dsh-permission-menu-left`)}},[open]);'
  js = js.replace(openDecl, openDecl + hook)

  // 4) Menu call gets the override class
  const menuAnchor = 'side:`top`,portal:true,anchor:'
  if (!js.includes(menuAnchor)) { bad(`${LIB_JS}: Menu side/portal call site not found`); return }
  js = js.replace(menuAnchor, 'side:`top`,portal:true,listClassName:PermissionSelect_module_css_default.menuAnchored,anchor:')

  // 5) trigger button carries the ref
  const btnAnchor = 'anchor:(0,react_jsx_runtime.jsxs)(`button`,{type:`button`,className:PermissionSelect_module_css_default.trigger,'
  if (!js.includes(btnAnchor)) { bad(`${LIB_JS}: trigger button literal not found`); return }
  js = js.replace(btnAnchor, 'anchor:(0,react_jsx_runtime.jsxs)(`button`,{ref:triggerRef,type:`button`,className:PermissionSelect_module_css_default.trigger,')

  if (dry) { ok(`${LIB_JS}: would patch (prefix ${pfx})`); return }
  backup(path)
  writeFileSync(path, js)
  try {
    execFileSync('node', ['--check', path], { stdio: 'pipe' })
    ok(`${LIB_JS} patched and syntax-checked (prefix ${pfx})`)
  } catch (e) {
    bad(`${LIB_JS} written but fails \`node --check\`; restore with --restore`)
    console.log(String(e.stderr ?? e).slice(0, 400))
  }
}

// ---------- verify ----------
function verify(root) {
  const files = {
    [SRC_TSX]: 'source',
    [LIB_JS]: 'runtime bundle',
  }
  for (const [rel, label] of Object.entries(files)) {
    const path = join(root, rel)
    if (!existsSync(path)) { bad(`${rel} missing`); continue }
    if (readFileSync(path, 'utf8').includes(MARK)) ok(`${label} carries the fix`)
    else bad(`${label} does NOT carry the fix`)
  }
  const bundle = join(root, LIB_JS)
  if (existsSync(bundle)) {
    try { execFileSync('node', ['--check', bundle], { stdio: 'pipe' }); ok('bundle syntax valid') }
    catch { bad('bundle syntax INVALID') }
  }
}

// ---------- restore ----------
function restore(root) {
  for (const rel of [SRC_TSX, SRC_CSS, LIB_JS]) {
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
const explicit = pathIdx >= 0 ? argv[pathIdx + 1] : undefined

/**
 * Find the permission-presets package root. Node hoisting differs by install
 * kind: a global install nests it under the dsh package, while a local npm
 * install hoists it as a sibling. Both layouts occur on this machine, so probe
 * each instead of assuming one. `--path` may name either the dsh package root
 * or the presets package itself.
 */
function resolvePackageRoot() {
  const dshRoot = resolveDshRoot(explicit)
  /* A hoisted install puts the presets package one scope directory over:
     <root>/node_modules/@deepseek-ai/<pkg>, i.e. two hops up from the dsh
     package directory itself. */
  const candidates = [
    join(dshRoot, 'node_modules', PKG_NAME),                  // nested (global install)
    join(dshRoot, '..', '..', PKG_NAME),                      // hoisted sibling
    dshRoot,                                                  // --path was the package itself
  ]
  for (const c of candidates) {
    if (existsSync(join(c, 'package.json'))) {
      try {
        const name = JSON.parse(readFileSync(join(c, 'package.json'), 'utf8')).name
        if (name === PKG_NAME) return c
      } catch { /* try next */ }
    }
  }
  bad(`cannot locate ${PKG_NAME} from ${dshRoot}`)
  console.log('  tried:')
  for (const c of candidates) console.log(`    ${c}`)
  process.exit(1)
}

const root = resolvePackageRoot()
console.log(`dsh package : ${root}`)
try {
  const v = JSON.parse(readFileSync(join(resolveDshRoot(explicit), 'package.json'), 'utf8')).version
  console.log(`dsh version : ${v}`)
} catch { /* version is informational */ }
console.log('')

if (!existsSync(root)) {
  bad(`package not installed at ${root}`)
  process.exit(1)
}

if (doRestore) {
  console.log('restore:')
  restore(root)
} else {
  console.log(dry ? 'dry run (nothing written):' : 'apply:')
  patchTsx(root, dry)
  patchCss(root, dry)
  patchBundle(root, dry)
  if (!dry) { console.log('\nverify:'); verify(root) }
}

console.log('')
if (failed > 0) {
  console.log(`${failed} check(s) failed.`)
  if (!dry) console.log('The upstream layout may have changed — inspect the files before retrying.')
  process.exit(1)
}
console.log(dry ? 'dry run clean.' : 'all good. Reload the DSH web page (F5) to pick up the bundle.')
