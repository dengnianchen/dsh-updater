#!/usr/bin/env node
/**
 * Give every main panel a shell-level title row with an icon-only back control.
 *
 * WHY THIS EXISTS
 * ---------------
 * The centre column renders the `main` keyed slot directly: a plugin's main
 * panel is the whole column and the shell provides no header, so opening a
 * global panel from the left sidebar leaves no in-panel way back to the
 * conversation (a session row in the sidebar still works). This patch adds to
 * `@deepseek-ai/dsh-client-ui-layout`:
 *
 *   - a title row above every non-conversation main panel, showing a back-arrow
 *     button (selectPanel(null); its localized aria-label/title read
 *     「返回会话」) and the entry's sidebar label;
 *   - the `main.header` keyed slot (keyed by main panel id) so a panel can
 *     contribute its own controls to that row;
 *   - the row owns the frame's top clearance, and the wrapped panel body no
 *     longer re-applies it (`--dsh-frame-top-clearance` reset).
 *
 * The package lives inside the global @deepseek-ai/dsh install and is replaced
 * by `npm i -g @deepseek-ai/dsh@...`; the dsh-upgrade skill re-applies this
 * script after an upgrade (registered in its PATCHES list).
 *
 * USAGE
 *   node patch-main-header.mjs                 # apply / verify
 *   node patch-main-header.mjs --dry-run       # report only
 *   node patch-main-header.mjs --restore       # undo using this script's backups
 *   node patch-main-header.mjs --path <dir>    # explicit dsh package root or layout package root
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const MARK = 'dsh-main-panel-header'
const PKG_NAME = '@deepseek-ai/dsh-client-ui-layout'
const BAK = '.prepatch-main-header'
const FILES = [
  'src/client/AppFrame.tsx',
  'src/client/AppFrame.module.css',
  'src/client/index.ts',
  'src/client/shortcut-locales.ts',
  'lib/client.js',
]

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

/** Replace one exact anchor; report a miss so an upstream change is never silent. */
function replaceOnce(text, oldText, newText, label) {
  if (text.includes(newText)) return text
  const hits = text.split(oldText).length - 1
  if (hits !== 1) throw new Error(`${label}: expected 1 anchor, found ${hits} (upstream changed?)`)
  return text.replace(oldText, newText)
}

// ---------- readable source patch ----------
const CSS_ADD = `/* ${MARK}: shell title row above non-conversation main panels. */
.mainHeader {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  box-sizing: border-box;
  min-height: 36px;
  padding: calc(6px + var(--dsh-frame-top-clearance, 0px)) 10px 6px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
}
.mainBack {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.mainBack:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.mainBack:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
.mainHeaderTitle {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.mainHeaderActions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.mainBody {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
  /* The title row already consumed the frame's top clearance. */
  --dsh-frame-top-clearance: 0px;
}`

const MAIN_PANEL_OLD = `function MainPanel({ usePanelInfo, renderSlot }: Pick<PropsRuntime<'root'>, 'usePanelInfo'> & PropsRenderSlots<'main'>) {
  const panelId = usePanelInfo(info => info.activePanelId)
  return <div className={css.mainPanel} data-global-panel={panelId !== null || undefined}>
    {renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })}
  </div>
}`

const MAIN_PANEL_NEW = `/* ${MARK}: shell title row over every non-conversation main panel. */
function MainPanel({
  usePanelInfo, usePanelTitles, renderSlot, onBack, backLabel,
}: Pick<PropsRuntime<'root'>, 'usePanelInfo' | 'usePanelTitles'>
  & PropsRenderSlots<'main' | 'main.header'>
  & { onBack: () => void; backLabel: () => string }) {
  const panelId = usePanelInfo(info => info.activePanelId)
  const title = usePanelTitles(titles => panelId === null ? undefined : titles[panelId])
  return <div className={css.mainPanel} data-global-panel={panelId !== null || undefined}>
    {panelId !== null && <div className={css.mainHeader} data-main-header>
      <button type="button" className={css.mainBack} onClick={onBack} aria-label={backLabel()} title={backLabel()}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M15 5l-7 7 7 7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {title === undefined ? null : <span className={css.mainHeaderTitle}>{title}</span>}
      <span className={css.mainHeaderActions}>{renderSlot('main.header', {}, { entryKey: panelId })}</span>
    </div>}
    <div className={css.mainBody} data-main-body>
      {renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })}
    </div>
  </div>
}`

const TITLES_HELPER = `/* ${MARK}: sidebar entry labels double as main-panel titles. */
    const panelTitles = createSnapshotStore<Readonly<Record<string, string>>>({})
    const syncPanelTitles = (): void => {
      const next: Record<string, string> = {}
      for (const entry of ctx.slots.entriesOfSlot('sidebar.panellist')) {
        const id = entry.options.id
        if (id === undefined) continue
        const label = typeof entry.options.label === 'function' ? entry.options.label() : entry.options.label
        if (typeof label === 'string' && label !== '') next[id] = label
      }
      const previous = panelTitles.getSnapshot()
      const keys = Object.keys(next)
      if (keys.length === Object.keys(previous).length && keys.every(key => previous[key] === next[key])) return
      panelTitles.set(next)
    }
    const disposeTitleEntries = ctx.slots.subscribe('sidebar.panellist', syncPanelTitles)
    const disposeTitleLocale = ctx.locale.subscribe(syncPanelTitles)
    syncPanelTitles()
`

function patchSource(root, dry) {
  for (const rel of FILES.filter(f => f.startsWith('src/'))) {
    const path = join(root, rel)
    if (!existsSync(path)) { bad(`missing ${rel}`); continue }
    let text = readFileSync(path, 'utf8')
    if (text.includes(MARK)) { ok(`${rel} already patched`); continue }
    try {
      if (rel === 'src/client/AppFrame.tsx') {
        text = replaceOnce(text, MAIN_PANEL_OLD, MAIN_PANEL_NEW, rel)
        text = replaceOnce(
          text,
          `export interface AppFrameInjected {
  hooks: {
    foldedLandscape: HostObservable<boolean>
    /** Whether a plugin occupies the \`sidebar\` slot; an unoccupied frame reserves no sidebar column. */
    sidebarOccupied: HostObservable<boolean>
  }
}`,
          `export interface AppFrameInjected {
  hooks: {
    foldedLandscape: HostObservable<boolean>
    /** Whether a plugin occupies the \`sidebar\` slot; an unoccupied frame reserves no sidebar column. */
    sidebarOccupied: HostObservable<boolean>
    /** Localized sidebar entry labels, keyed by main panel id. */
    panelTitles: HostObservable<Readonly<Record<string, string>>>
  }
  /** Localized label of the main-panel back control. */
  backLabel: () => string
}`,
          rel + ': AppFrameInjected',
        )
        text = replaceOnce(
          text,
          `  & PropsRenderSlots<'sidebar' | 'main' | 'rightbar' | 'shell.bottom' | 'shell.overlay' | 'shell.leading'>`,
          `  & PropsRenderSlots<'sidebar' | 'main' | 'main.header' | 'rightbar' | 'shell.bottom' | 'shell.overlay' | 'shell.leading'>`,
          rel + ': render slots',
        )
        text = replaceOnce(
          text,
          `export function AppFrame({
  useStore,
  useSessions,
  usePanelInfo,
  useFoldedLandscape,
  useSidebarOccupied,
  actions,
  renderSlot,
  t,
}: AppFrameProps) {`,
          `export function AppFrame({
  useStore,
  useSessions,
  usePanelInfo,
  usePanelTitles,
  useFoldedLandscape,
  useSidebarOccupied,
  actions,
  renderSlot,
  t,
  backLabel,
}: AppFrameProps) {`,
          rel + ': AppFrame props',
        )
        text = replaceOnce(
          text,
          `  const main = useMemo(() => (
    <MainPanel usePanelInfo={usePanelInfo} renderSlot={renderSlot} />
  ), [usePanelInfo, renderSlot])`,
          `  const main = useMemo(() => (
    <MainPanel
      usePanelInfo={usePanelInfo}
      usePanelTitles={usePanelTitles}
      renderSlot={renderSlot}
      onBack={() => { actions.selectPanel(null) }}
      backLabel={backLabel}
    />
  ), [usePanelInfo, usePanelTitles, renderSlot, actions, backLabel])`,
          rel + ': main memo',
        )
      } else if (rel === 'src/client/AppFrame.module.css') {
        text = replaceOnce(
          text,
          `.mainPanel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}`,
          `.mainPanel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}

${CSS_ADD}`,
          rel,
        )
      } else if (rel === 'src/client/index.ts') {
        text = replaceOnce(
          text,
          `    'main': { kind: 'keyed'; scope: 'root' }`,
          `    'main': { kind: 'keyed'; scope: 'root' }
    /** Controls the active main panel contributes to the shell title row above it, keyed by main panel id. */
    'main.header': { kind: 'keyed'; scope: 'root' }`,
          rel + ': SlotMap',
        )
        text = replaceOnce(
          text,
          `    const panelInfo: HostObservable<PanelInfo> = {
      getSnapshot: () => instance.getSnapshot().panelInfo,
      subscribe: listener => instance.subscribe(listener),
    }`,
          `    const panelInfo: HostObservable<PanelInfo> = {
      getSnapshot: () => instance.getSnapshot().panelInfo,
      subscribe: listener => instance.subscribe(listener),
    }
${TITLES_HELPER}`,
          rel + ': panelTitles',
        )
        text = replaceOnce(
          text,
          `        'main': { kind: 'keyed', scope: 'root' },
        'rightbar': { kind: 'single', scope: 'root' },`,
          `        'main': { kind: 'keyed', scope: 'root' },
        'main.header': { kind: 'keyed', scope: 'root' },
        'rightbar': { kind: 'single', scope: 'root' },`,
          rel + ': root children',
        )
        text = replaceOnce(
          text,
          `      inject: (): AppFrameInjected => ({ hooks: { foldedLandscape, sidebarOccupied } }),`,
          `      inject: (): AppFrameInjected => ({
        hooks: { foldedLandscape, sidebarOccupied, panelTitles },
        backLabel: () => t('back'),
      }),`,
          rel + ': root inject',
        )
        text = replaceOnce(
          text,
          `      disposePanels()
      disposeRegistration()`,
          `      disposePanels()
      disposeTitleEntries()
      disposeTitleLocale()
      disposeRegistration()`,
          rel + ': dispose',
        )
      } else if (rel === 'src/client/shortcut-locales.ts') {
        text = replaceOnce(text, `export const zh = { toggle: '展开／收起左侧栏' }`, `export const zh = { toggle: '展开／收起左侧栏', back: '返回会话' }`, rel + ': zh')
        text = replaceOnce(text, `export const en: Record<keyof typeof zh, string> = { toggle: 'Toggle left sidebar' }`, `export const en: Record<keyof typeof zh, string> = { toggle: 'Toggle left sidebar', back: 'Back to session' }`, rel + ': en')
        text = replaceOnce(text, `  'toggle': '左サイドバーを切り替え',`, `  'toggle': '左サイドバーを切り替え',\n  'back': 'セッションに戻る',`, rel + ': ja')
        text = replaceOnce(text, `export const es = { toggle: 'Alternar barra lateral izquierda' }`, `export const es = { toggle: 'Alternar barra lateral izquierda', back: 'Volver a la sesión' }`, rel + ': es')
        text = replaceOnce(text, `export const fr = { toggle: 'Basculer la barre latérale gauche' }`, `export const fr = { toggle: 'Basculer la barre latérale gauche', back: 'Retour à la session' }`, rel + ': fr')
        text = replaceOnce(text, `export const de = { toggle: 'Linke Seitenleiste umschalten' }`, `export const de = { toggle: 'Linke Seitenleiste umschalten', back: 'Zurück zur Sitzung' }`, rel + ': de')
        text = replaceOnce(text, `export const ru = { toggle: 'Переключить левую боковую панель' }`, `export const ru = { toggle: 'Переключить левую боковую панель', back: 'Вернуться к сессии' }`, rel + ': ru')
        text = replaceOnce(text, `export const pt = { toggle: 'Alternar barra lateral esquerda' }`, `export const pt = { toggle: 'Alternar barra lateral esquerda', back: 'Voltar à sessão' }`, rel + ': pt')
        text = `/* ${MARK}: layout title-row labels */\n` + text
      }
    } catch (error) {
      bad(String(error.message))
      continue
    }
    if (!text.includes(MARK)) { bad(`${rel}: patch did not land as expected`); continue }
    if (dry) { ok(`${rel}: would patch`); continue }
    backup(path)
    writeFileSync(path, text)
    ok(`${rel} patched`)
  }
}

// ---------- runtime bundle patch ----------
const BUNDLE_CSS = '.pI_x6G_mainHeader{flex:none;display:flex;align-items:center;gap:8px;box-sizing:border-box;min-height:36px;padding:calc(6px + var(--dsh-frame-top-clearance,0px)) 10px 6px;border-bottom:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}'
  + '.pI_x6G_mainBack{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}'
  + '.pI_x6G_mainBack:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}'
  + '.pI_x6G_mainBack:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}'
  + '.pI_x6G_mainHeaderTitle{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}'
  + '.pI_x6G_mainHeaderActions{margin-left:auto;display:flex;align-items:center;gap:6px;flex:none}'
  + '.pI_x6G_mainBody{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;--dsh-frame-top-clearance:0px}'

const BUNDLE_PAIRS = [
  [
    'var AppFrame_module_css_default={"bottomRow":`pI_x6G_bottomRow`,"centerCol":`pI_x6G_centerCol`,"drawerMask":`pI_x6G_drawerMask`,"frame":`pI_x6G_frame`,"handle":`pI_x6G_handle`,"leadingSeat":`pI_x6G_leadingSeat`,"mainPanel":`pI_x6G_mainPanel`,"overlayLayer":`pI_x6G_overlayLayer`,"rightbarCol":`pI_x6G_rightbarCol`,"sidebarCol":`pI_x6G_sidebarCol`};',
    'var AppFrame_module_css_default={"bottomRow":`pI_x6G_bottomRow`,"centerCol":`pI_x6G_centerCol`,"drawerMask":`pI_x6G_drawerMask`,"frame":`pI_x6G_frame`,"handle":`pI_x6G_handle`,"leadingSeat":`pI_x6G_leadingSeat`,"mainBack":`pI_x6G_mainBack`,"mainBody":`pI_x6G_mainBody`,"mainHeader":`pI_x6G_mainHeader`,"mainHeaderActions":`pI_x6G_mainHeaderActions`,"mainHeaderTitle":`pI_x6G_mainHeaderTitle`,"mainPanel":`pI_x6G_mainPanel`,"overlayLayer":`pI_x6G_overlayLayer`,"rightbarCol":`pI_x6G_rightbarCol`,"sidebarCol":`pI_x6G_sidebarCol`};',
  ],
  [
    'function MainPanel({usePanelInfo,renderSlot}){const panelId=usePanelInfo(info=>info.activePanelId);return(0,react_jsx_runtime.jsx)(`div`,{className:AppFrame_module_css_default.mainPanel,"data-global-panel":panelId!==null||void 0,children:renderSlot(`main`,{},{entryKey:panelId??`conversation`})})}',
    'function MainPanel({usePanelInfo,usePanelTitles,renderSlot,onBack,backLabel}){/* ' + MARK + ' */const panelId=usePanelInfo(info=>info.activePanelId);const title=usePanelTitles(titles=>panelId===null?void 0:titles[panelId]);return(0,react_jsx_runtime.jsxs)(`div`,{className:AppFrame_module_css_default.mainPanel,"data-global-panel":panelId!==null||void 0,children:[panelId!==null&&(0,react_jsx_runtime.jsxs)(`div`,{className:AppFrame_module_css_default.mainHeader,"data-main-header":true,children:[(0,react_jsx_runtime.jsxs)(`button`,{type:`button`,className:AppFrame_module_css_default.mainBack,onClick:onBack,"aria-label":backLabel(),title:backLabel(),children:(0,react_jsx_runtime.jsx)(`svg`,{width:15,height:15,viewBox:`0 0 24 24`,fill:`none`,"aria-hidden":`true`,children:(0,react_jsx_runtime.jsx)(`path`,{d:`M15 5l-7 7 7 7`,stroke:`currentColor`,strokeWidth:1.8,strokeLinecap:`round`,strokeLinejoin:`round`})})}),title===void 0?null:(0,react_jsx_runtime.jsx)(`span`,{className:AppFrame_module_css_default.mainHeaderTitle,children:title}),(0,react_jsx_runtime.jsx)(`span`,{className:AppFrame_module_css_default.mainHeaderActions,children:renderSlot(`main.header`,{},{entryKey:panelId})})]}),(0,react_jsx_runtime.jsx)(`div`,{className:AppFrame_module_css_default.mainBody,"data-main-body":true,children:renderSlot(`main`,{},{entryKey:panelId??`conversation`})})]})}',
  ],
  [
    'function AppFrame({useStore,useSessions,usePanelInfo,useFoldedLandscape,useSidebarOccupied,actions,renderSlot,t}){',
    'function AppFrame({useStore,useSessions,usePanelInfo,usePanelTitles,useFoldedLandscape,useSidebarOccupied,actions,renderSlot,t,backLabel}){',
  ],
  [
    'const main=(0,react.useMemo)(()=>(0,react_jsx_runtime.jsx)(MainPanel,{usePanelInfo,renderSlot}),[usePanelInfo,renderSlot]);',
    'const main=(0,react.useMemo)(()=>(0,react_jsx_runtime.jsx)(MainPanel,{usePanelInfo,usePanelTitles,renderSlot,onBack:()=>actions.selectPanel(null),backLabel}),[usePanelInfo,usePanelTitles,renderSlot,actions,backLabel]);',
  ],
  [
    'const zh={toggle:`展开／收起左侧栏`};const en={toggle:`Toggle left sidebar`};const ja={"toggle":`左サイドバーを切り替え`};const es={toggle:`Alternar barra lateral izquierda`};const fr={toggle:`Basculer la barre latérale gauche`};const de={toggle:`Linke Seitenleiste umschalten`};const ru={toggle:`Переключить левую боковую панель`};const pt={toggle:`Alternar barra lateral esquerda`};',
    'const zh={toggle:`展开／收起左侧栏`,back:`返回会话`};const en={toggle:`Toggle left sidebar`,back:`Back to session`};const ja={"toggle":`左サイドバーを切り替え`,"back":`セッションに戻る`};const es={toggle:`Alternar barra lateral izquierda`,back:`Volver a la sesión`};const fr={toggle:`Basculer la barre latérale gauche`,back:`Retour à la session`};const de={toggle:`Linke Seitenleiste umschalten`,back:`Zurück zur Sitzung`};const ru={toggle:`Переключить левую боковую панель`,back:`Вернуться к сессии`};const pt={toggle:`Alternar barra lateral esquerda`,back:`Voltar à sessão`};',
  ],
  [
    'const panelInfo={getSnapshot:()=>instance.getSnapshot().panelInfo,subscribe:listener=>instance.subscribe(listener)};',
    'const panelInfo={getSnapshot:()=>instance.getSnapshot().panelInfo,subscribe:listener=>instance.subscribe(listener)};'
      + '/* ' + MARK + ' */const panelTitles=(0,_deepseek_ai_dsh_client_store.createSnapshotStore)({});'
      + 'const syncPanelTitles=()=>{const next={};for(const entry of ctx.slots.entriesOfSlot(`sidebar.panellist`)){'
      + 'const id=entry.options.id;if(id===void 0)continue;'
      + 'const label=typeof entry.options.label===`function`?entry.options.label():entry.options.label;'
      + 'if(typeof label===`string`&&label!==``)next[id]=label}'
      + 'const previous=panelTitles.getSnapshot();const keys=Object.keys(next);'
      + 'if(keys.length===Object.keys(previous).length&&keys.every(key=>previous[key]===next[key]))return;'
      + 'panelTitles.set(next)};const disposeTitleEntries=ctx.slots.subscribe(`sidebar.panellist`,syncPanelTitles);'
      + 'const disposeTitleLocale=ctx.locale.subscribe(syncPanelTitles);syncPanelTitles();',
  ],
  [
    'children:{"sidebar":{kind:`single`,scope:`root`},"main":{kind:`keyed`,scope:`root`},"rightbar":{kind:`single`,scope:`root`},"shell.bottom":{kind:`single`,scope:`root`},"shell.overlay":{kind:`list`,scope:`root`},"shell.leading":{kind:`single`,scope:`root`}},store,inject:()=>({hooks:{foldedLandscape,sidebarOccupied}})',
    'children:{"sidebar":{kind:`single`,scope:`root`},"main":{kind:`keyed`,scope:`root`},"main.header":{kind:`keyed`,scope:`root`},"rightbar":{kind:`single`,scope:`root`},"shell.bottom":{kind:`single`,scope:`root`},"shell.overlay":{kind:`list`,scope:`root`},"shell.leading":{kind:`single`,scope:`root`}},store,inject:()=>({hooks:{foldedLandscape,sidebarOccupied,panelTitles},backLabel:()=>t(`back`)})',
  ],
  [
    'disposeShortcut();layout.dispose();disposePanels();disposeRegistration();disposePanelInfo();disposeWidths();disposeService()',
    'disposeShortcut();layout.dispose();disposePanels();disposeTitleEntries();disposeTitleLocale();disposeRegistration();disposePanelInfo();disposeWidths();disposeService()',
  ],
  [
    '.pI_x6G_overlayLayer>*{pointer-events:auto}`}}})});',
    '.pI_x6G_overlayLayer>*{pointer-events:auto}' + BUNDLE_CSS + '`}}})});',
  ],
]

function patchBundle(root, dry) {
  const path = join(root, 'lib/client.js')
  if (!existsSync(path)) { bad('missing lib/client.js'); return }
  let js = readFileSync(path, 'utf8')
  if (js.includes(MARK)) { ok('lib/client.js already patched'); return }
  try {
    for (const [i, [oldText, newText]] of BUNDLE_PAIRS.entries()) {
      js = replaceOnce(js, oldText, newText, `lib/client.js anchor #${i + 1}`)
    }
  } catch (error) {
    bad(String(error.message))
    return
  }
  if (!js.includes(MARK) || js.split(`back:`).length < 2) {
    bad('lib/client.js: patch did not land as expected')
    return
  }
  if (dry) { ok('lib/client.js: would patch'); return }
  backup(path)
  writeFileSync(path, js)
  try {
    execFileSync('node', ['--check', path], { stdio: 'pipe' })
    ok('lib/client.js patched and syntax-checked')
  } catch (e) {
    bad('lib/client.js written but fails `node --check`; restore with --restore')
    console.log(String(e.stderr ?? e).slice(0, 400))
  }
}

// ---------- verify / restore ----------
function verify(root) {
  for (const rel of FILES) {
    const path = join(root, rel)
    if (!existsSync(path)) { bad(`${rel} missing`); continue }
    if (readFileSync(path, 'utf8').includes(MARK)) ok(`${rel} carries the fix`)
    else bad(`${rel} does NOT carry the fix`)
  }
  const bundle = join(root, 'lib/client.js')
  if (existsSync(bundle)) {
    try { execFileSync('node', ['--check', bundle], { stdio: 'pipe' }); ok('bundle syntax valid') }
    catch { bad('bundle syntax INVALID') }
  }
}

function restore(root) {
  for (const rel of FILES) {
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
console.log(`layout pkg : ${root}`)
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
