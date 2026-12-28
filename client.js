/**
 * dsh-updater — Client half.
 *
 * One settings block on this plugin's own Plugins detail page. It
 *   - checks for a newer release when the row first mounts,
 *   - offers a channel choice (rc / alpha) with the resolved target version,
 *   - on update, asks the Host to open a session seeded with the upgrade prompt.
 *
 * If the Host cannot open that session — for example after an API change in a
 * newer DSH — the row falls back to showing the prompt so it can be copied and
 * pasted into a new session by hand.
 */

window.__ModuleLoader__.load({
  /* Must equal the package name: the module loader keys factories by the boot
     graph's entry id, which is the package name derived from package.json. A
     short id here registers under a name no graph row owns and the bundle is
     reported as "duplicate factory registration" / "could not load". */
  id: '@dyapple/dsh-updater',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    /* The dialog manager exposes the same dismissal the Settings panel uses
       for Escape, so opening the upgrade session can put the settings away. */
    let closeTopModal
    try { closeTopModal = require('@deepseek-ai/dsh-client-ui-primitives').closeTopModal } catch { closeTopModal = undefined }

    const NS = 'dsh-updater'
    const PACKAGE_NAME = '@dyapple/dsh-updater'
    const STATUS_ROUTE = '/api/dsh-updater/status'
    const START_ROUTE = '/api/dsh-updater/start'
    /** Order inside the bundle's `plugins.bundle.settings` slot. */
    const ROW_ORDER = 101

    const zh = {
      title: '检查更新',
      description: '查看 DeepSeek Harness 是否有新版本，并在新会话中通过升级技能完成更新。',
      checking: '正在检查版本…',
      upToDate: '已是最新版本',
      available: '有可用更新',
      installed: '当前版本',
      target: '目标版本',
      channel: '更新通道',
      channelRc: '正式版 (rc)',
      channelAlpha: '预发布（含 rc）',
      update: '更新',
      starting: '正在打开升级会话…',
      failed: '检查失败',
      retry: '重试',
      unavailable: '无法检查更新',
      startFailed: '无法自动打开会话，请手动新建一个会话并粘贴下面的内容：',
      copied: '已复制',
      copy: '复制提示词',
      noTarget: '该通道暂无可用版本',
      newer: '新版本',
    }

    const en = {
      title: 'Check for updates',
      description: 'Look up newer DeepSeek Harness releases and run the upgrade in a new session through the upgrade skill.',
      checking: 'Checking for updates…',
      upToDate: 'Up to date',
      available: 'Update available',
      installed: 'Installed',
      target: 'Target',
      channel: 'Channel',
      channelRc: 'Release (rc)',
      channelAlpha: 'Pre-release (incl. rc)',
      update: 'Update',
      starting: 'Opening the upgrade session…',
      failed: 'Check failed',
      retry: 'Retry',
      unavailable: 'Cannot check for updates',
      startFailed: 'Could not open a session automatically. Create one and paste this:',
      copied: 'Copied',
      copy: 'Copy prompt',
      noTarget: 'No version on this channel',
      newer: 'newer',
    }

    const css = {
      row: {
        borderBottom: '0.5px solid var(--dsw-alias-border-l2)',
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '16px 0',
      },
      text: { display: 'flex', flexDirection: 'column', gap: '4px', flex: 1, minWidth: 0, paddingRight: '48px' },
      title: { color: 'var(--dsw-alias-label-primary)', fontSize: '14px', lineHeight: '22px' },
      desc: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '12px', lineHeight: '18px' },
      controls: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' },
      select: {
        height: '36px',
        borderRadius: 'var(--dsw-radius-md)',
        border: 'none',
        background: 'var(--dsw-alias-bg-module-platform)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '14px',
        padding: '0 12px',
        fontFamily: 'inherit',
        cursor: 'pointer',
        maxWidth: '220px',
      },
      button: {
        height: '36px',
        borderRadius: 'var(--dsw-radius-md)',
        border: 'none',
        background: 'var(--dsw-alias-state-business-primary)',
        color: 'var(--dsw-alias-label-primary-inverted)',
        fontSize: '14px',
        padding: '0 16px',
        fontFamily: 'inherit',
        fontWeight: 500,
        cursor: 'pointer',
      },
      buttonDisabled: { opacity: 0.5, cursor: 'default' },
      badge: {
        alignSelf: 'flex-start',
        borderRadius: '999px',
        fontSize: '11px',
        lineHeight: '18px',
        padding: '0 8px',
        background: 'var(--dsw-alias-state-business-tertiary)',
        color: 'var(--dsw-alias-state-business-primary)',
      },
      prompt: {
        gridColumn: '1 / -1',
        marginTop: '8px',
        padding: '10px 12px',
        borderRadius: 'var(--dsw-radius-md)',
        background: 'var(--dsw-alias-bg-module-platform)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '12px',
        lineHeight: '18px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        maxHeight: '220px',
        overflow: 'auto',
        fontFamily: 'var(--ds-font-family-code, monospace)',
      },
    }

    function UpdaterRow({ t, onStarted }) {
      const [state, setState] = React.useState({ phase: 'checking' })
      const [channel, setChannel] = React.useState('rc')
      const [busy, setBusy] = React.useState(false)
      const [fallback, setFallback] = React.useState(null)
      const [copied, setCopied] = React.useState(false)

      const check = React.useCallback(async (force) => {
        setState({ phase: 'checking' })
        try {
          const res = await fetch(`${STATUS_ROUTE}${force === true ? '?force=1' : ''}`, {
            credentials: 'same-origin',
          })
          const body = await res.json()
          if (body?.ok !== true) {
            setState({ phase: 'failed', reason: body?.error ?? `HTTP ${res.status}` })
            return
          }
          setState({ phase: 'ready', data: body })
        } catch (error) {
          setState({ phase: 'failed', reason: String(error?.message ?? error) })
        }
      }, [])

      React.useEffect(() => { void check(false) }, [check])

      const data = state.phase === 'ready' ? state.data : null
      const target = data === null ? null : (channel === 'alpha' ? data.alpha : data.rc)
      const hasUpdate = data === null ? false
        : channel === 'alpha' ? data.alphaUpdate : data.rcUpdate

      const start = async () => {
        setBusy(true)
        setFallback(null)
        try {
          const res = await fetch(START_ROUTE, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ channel }),
          })
          const body = await res.json()
          if (body?.ok !== true) {
            setFallback({ reason: body?.reason ?? `HTTP ${res.status}`, prompt: body?.prompt ?? null })
          } else {
            setFallback(null)
            if (typeof onStarted === 'function') {
              try { onStarted(body) } catch { /* navigation is best-effort; the Host session exists */ }
            }
          }
        } catch (error) {
          setFallback({ reason: String(error?.message ?? error), prompt: null })
        } finally {
          setBusy(false)
        }
      }

      const copyPrompt = async () => {
        if (fallback?.prompt === null || fallback?.prompt === undefined) return
        try {
          await navigator.clipboard.writeText(fallback.prompt)
          setCopied(true)
          setTimeout(() => setCopied(false), 1500)
        } catch { /* clipboard may be denied; the text stays selectable */ }
      }

      let statusLine
      if (state.phase === 'checking') statusLine = t('checking')
      else if (state.phase === 'failed') statusLine = `${t('failed')}: ${state.reason}`
      else if (data?.error !== null && data?.error !== undefined && data.rc === null) {
        statusLine = `${t('unavailable')}: ${data.error}`
      } else if (hasUpdate) {
        statusLine = `${t('installed')} ${data.installed} → ${target}`
      } else {
        statusLine = `${t('upToDate')} · ${t('installed')} ${data?.installed ?? '—'}`
      }

      const disabled = busy || state.phase !== 'ready' || !hasUpdate

      return h('div', { style: { display: 'grid', gridTemplateColumns: '1fr auto', alignItems: 'center', gap: '0 8px', borderBottom: '0.5px solid var(--dsw-alias-border-l2)', padding: '16px 0' } },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0, paddingRight: '48px' } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('div', { style: css.title }, t('title')),
            hasUpdate ? h('span', { style: css.badge }, t('newer')) : null,
          ),
          h('div', { style: css.desc, role: state.phase === 'failed' ? 'alert' : undefined }, statusLine),
          h('div', { style: { ...css.desc, marginTop: '2px' } }, t('description')),
        ),
        h('div', { style: css.controls },
          h('select', {
            style: css.select,
            value: channel,
            disabled: busy,
            'aria-label': t('channel'),
            onChange: (event) => { setChannel(event.target.value); setFallback(null) },
          },
            h('option', { value: 'rc' }, `${t('channelRc')}${data?.rc ? ` · ${data.rc}` : ''}`),
            h('option', { value: 'alpha' }, `${t('channelAlpha')}${data?.alpha ? ` · ${data.alpha}` : ''}`),
          ),
          state.phase === 'failed'
            ? h('button', { type: 'button', style: css.button, onClick: () => void check(true) }, t('retry'))
            : h('button', {
                type: 'button',
                style: disabled ? { ...css.button, ...css.buttonDisabled } : css.button,
                disabled,
                title: target === null ? t('noTarget') : `${t('target')} ${target}`,
                onClick: () => { void start() },
              }, busy ? t('starting') : t('update')),
        ),
        fallback !== null
          ? h('div', { style: { gridColumn: '1 / -1' } },
              h('div', { style: { ...css.desc, marginTop: '8px', color: 'var(--dsw-alias-state-warn-primary)' } },
                `${t('startFailed')}  (${fallback.reason})`,
              ),
              fallback.prompt !== null
                ? h(React.Fragment, null,
                    h('div', { style: css.prompt }, fallback.prompt),
                    h('button', {
                      type: 'button',
                      style: { ...css.button, marginTop: '8px', height: '28px', fontSize: '12px' },
                      onClick: () => { void copyPrompt() },
                    }, copied ? t('copied') : t('copy')),
                  )
                : null,
            )
          : null,
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-updater: dictionaries')
        const t = ctx.locale.bind(NS)
        const revealUpgradeSession = (body) => {
          try {
            if (typeof closeTopModal === 'function') closeTopModal(window.document)
          } catch { /* a foreign modal layer changed; still try to navigate */ }
          try {
            const uiWorkspace = ctx.get('uiWorkspace')
            if (typeof body?.sessionId === 'string' && uiWorkspace !== undefined
              && typeof uiWorkspace.openSession === 'function') {
              uiWorkspace.openSession(body.sessionId)
            }
          } catch (error) {
            console.warn('[dsh-updater] could not open the upgrade session:', error)
          }
        }
        ctx.slots.inject('plugins.bundle.settings', () => ctx.slots.register({
          name: 'plugins.bundle.settings',
          id: 'dsh-updater',
          order: ROW_ORDER,
          locale: NS,
          inject: () => ({ onStarted: revealUpgradeSession }),
        }, ({ t: rowT, onStarted, subject }) => {
          const own = subject !== null && typeof subject === 'object' && subject.kind === 'bundle' &&
            subject.pkg !== null && typeof subject.pkg === 'object' && subject.pkg.name === PACKAGE_NAME
          return own ? h(UpdaterRow, { t: rowT ?? t, onStarted }) : null
        }))
      },
    }
  },
})
