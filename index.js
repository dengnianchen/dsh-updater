/**
 * dsh-updater — Host half.
 *
 * Publishes a same-origin JSON route the Settings row reads, following the
 * pattern the other local bundles here use (a plain `webServer` route instead
 * of a typert Remote service, which needs the compiled-TS decorator pipeline
 * that a hand-written JS plugin cannot reasonably satisfy).
 *
 *   GET /api/dsh-updater/status  → { ok, installed, installRoot, rc, alpha,
 *                                    rcUpdate, alphaUpdate, channel targets, error }
 *
 * Why the update itself is not performed here: a version bump can change the
 * install layout, the files a patch targets, and which plugin versions remain
 * compatible. Those are judgements an Agent makes from what it finds, not
 * commands a shipped script can replay safely. This route therefore only
 * reports state; the upgrade runs through the `dsh-upgrade` skill in a session.
 *
 * @module dsh-updater
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { realpathSync as realpathNative } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

const STATUS_PATH = '/api/dsh-updater/status'
const START_PATH = '/api/dsh-updater/start'
/** Cache the npm lookup so opening the panel repeatedly does not hit the registry. */
const LOOKUP_TTL_MS = 10 * 60 * 1000
const LOOKUP_TIMEOUT_MS = 20_000
/** Hard cap on any single shell/npm call, so a route can never hang a request. */
const EXEC_TIMEOUT_MS = 15_000
/** One-shot automation title prefix; the scheduler appends the timestamp to the session name. */
const SCHEDULE_TITLE = 'DeepSeek Harness 升级'
/** Whole-response deadline; the panel shows a retry rather than spinning forever. */
const ROUTE_DEADLINE_MS = 25_000

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

/** A web Response, which DSH 0.2.2's route layer understands. */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
}

/** Write that same payload onto a raw node response (DSH 0.2.1's contract). */
function writeJson(res, status, body) {
  if (res === undefined || typeof res.end !== 'function') return
  if (res.headersSent || res.writableEnded) return
  const text = JSON.stringify(body)
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': Buffer.byteLength(text) })
  res.end(text)
}

/**
 * Resolve the DSH install that is actually serving this page.
 *
 * Prefer the running Host's own package root over `which dsh`: the two differ
 * whenever a second copy is launched from a local checkout (an isolated test
 * profile, a pinned older release), and reporting the PATH one would then
 * describe a different install than the one the user is looking at. The module
 * walk below locates the `@deepseek-ai/dsh` package that owns this file.
 */
function runningInstallRoot() {
  /* argv[1] may be relative (`./node_modules/.bin/dsh`), which is exactly how an
     isolated profile is started from its own directory, so resolve it first. */
  const candidates = []
  try {
    const entry = process.argv[1]
    if (typeof entry === 'string' && entry !== '') {
      candidates.push(entry, resolve(entry))
    }
  } catch { /* fall through */ }
  for (const candidate of candidates) {
    /* `.bin/dsh` is a symlink into the package, so match only after resolving
       it; the unresolved path carries no `@deepseek-ai/dsh` segment. */
    for (const path of [candidate, realpathSync.orNull(candidate)]) {
      if (path === null) continue
      const at = path.lastIndexOf('/@deepseek-ai/dsh/')
      if (at >= 0) return path.slice(0, at + '/@deepseek-ai/dsh'.length)
    }
  }
  return null
}

/** Resolve the active dsh install from `which dsh`, used when the walk fails. */
async function installFacts() {
  /* Test hook: lets a verification run pretend an older build is installed so
     the update path can be exercised without publishing a release. Never set
     in normal use. */
  const forced = process.env.DSH_UPDATER_FAKE_INSTALLED
  if (typeof forced === 'string' && forced !== '') {
    return { version: forced, root: runningInstallRoot() ?? '(forced)' }
  }
  const running = runningInstallRoot()
  if (running !== null) {
    try {
      const pkg = JSON.parse(await readFile(join(running, 'package.json'), 'utf8'))
      if (pkg.name === '@deepseek-ai/dsh') return { version: pkg.version, root: running }
    } catch { /* fall through */ }
  }
  const { stdout: bin } = await run('sh', ['-c', 'command -v dsh'], { timeout: EXEC_TIMEOUT_MS })
  const { stdout: real } = await run('readlink', ['-f', bin.trim()], { timeout: EXEC_TIMEOUT_MS })
  const marker = '/lib/node_modules/'
  const at = real.indexOf(marker)
  if (at < 0) throw new Error(`cannot derive install root from ${real.trim()}`)
  const root = join(real.slice(0, at + marker.length), '@deepseek-ai/dsh')
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  return { version: pkg.version, root }
}

/** realpath that yields null instead of throwing for a path that does not exist. */
const realpathSync = {
  orNull(path) {
    try { return realpathNative(path) } catch { return null }
  },
}

/** Reject rather than hang when a cooperative call outlives the request budget. */
function withDeadline(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms).unref?.()),
  ])
}

/** Semver-ish comparison including pre-release ordering. */
function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre] = v.split('-')
    return { nums: core.split('.').map(Number), pre: pre ?? null }
  }
  const pa = parse(a), pb = parse(b)
  for (let i = 0; i < 3; i++) {
    const x = pa.nums[i] ?? 0, y = pb.nums[i] ?? 0
    if (x !== y) return x < y ? -1 : 1
  }
  if (pa.pre === pb.pre) return 0
  if (pa.pre === null) return 1        // a release outranks its own pre-releases
  if (pb.pre === null) return -1
  return pa.pre < pb.pre ? -1 : 1
}

/** The pre-release identifier of a version, or null for a plain release. */
function preReleaseOf(version) {
  const at = version.indexOf('-')
  return at < 0 ? null : version.slice(at + 1)
}

/** Whether a version is on the experimental `-alpha` line. */
function isAlphaVersion(version) {
  const pre = preReleaseOf(version)
  return pre !== null && /^alpha(\.|$)/.test(pre)
}

/**
 * Newest version per channel across a published list.
 *
 * Two channels: the stable line (plain releases and `-rc.N`) and the
 * pre-release line, which covers **every** pre-release including rc — an rc is
 * a pre-release, and treating only `-alpha` as pre-release made that channel
 * offer something older than the stable one (0.3.0-alpha.1 next to
 * 0.3.0-rc.1). The pre-release target is also floored at the stable one, so
 * choosing it can never be a downgrade.
 *
 * Classification reads the version string, not the dist-tag it sits under:
 * upstream moves a new rc line between tags (0.3.0-rc.1 was published under
 * `next` while `latest` still pointed at 0.2.2-rc.5), so a tag-driven lookup
 * reported the older line as newest. Tags are applied afterwards as a floor,
 * for a version the list has not caught up with yet.
 */
function pickChannels(versions, tags) {
  const out = { rc: null, alpha: null }
  const raise = (channel, version) => {
    if (typeof version !== 'string' || version === '') return
    if (out[channel] === null || compareVersions(version, out[channel]) > 0) out[channel] = version
    /* A plain release is not a pre-release, but it is what the pre-release
       channel would land on once every rc is older; the floor below covers it. */
    if (channel === 'rc' && preReleaseOf(version) !== null
      && (out.alpha === null || compareVersions(version, out.alpha) > 0)) {
      out.alpha = version
    }
  }
  for (const version of versions) {
    if (typeof version !== 'string' || version === '') continue
    raise(isAlphaVersion(version) ? 'alpha' : 'rc', version)
  }
  for (const value of [tags.latest, tags.next, tags.alpha]) {
    if (typeof value !== 'string' || value === '') continue
    raise(isAlphaVersion(value) ? 'alpha' : 'rc', value)
  }
  if (out.rc !== null && (out.alpha === null || compareVersions(out.rc, out.alpha) > 0)) out.alpha = out.rc
  return out
}

/** Bundled skill bodies; the upgrade + patch procedures travel with the plugin. */
const SKILL_DEFS = [
  { name: 'dsh-upgrade', url: new URL('./assets/dsh-upgrade.md', import.meta.url) },
  { name: 'dsh-patch-permission-menu', url: new URL('./assets/dsh-patch-permission-menu.md', import.meta.url) },
]

/** Split a skill Markdown file into its frontmatter description and body. */
function parseSkillMarkdown(raw) {
  if (!raw.startsWith('---\n')) throw new Error('skill file has no frontmatter')
  const end = raw.indexOf('\n---\n', 4)
  if (end < 0) throw new Error('skill file frontmatter is not closed')
  const meta = raw.slice(4, end)
  const line = meta.split('\n').find(entry => entry.startsWith('description:'))
  if (line === undefined) throw new Error('skill file frontmatter has no description')
  return { description: line.slice('description:'.length).trim(), body: raw.slice(end + 5) }
}

/**
 * Register the bundled skills (`dsh-upgrade` and `dsh-patch-permission-menu`)
 * when the composition has a skill registry. The body is re-read on every
 * load, and `{{scriptsDir}}` resolves to the installed plugin's scripts dir.
 */
function registerSkills(ctx) {
  const providerName = 'dsh-updater'
  const resourceBase = { kind: 'directory', path: fileURLToPath(new URL('./assets/', import.meta.url)) }
  const scriptsDir = fileURLToPath(new URL('./assets/scripts', import.meta.url))
  const invocation = { modelInvocable: true, userInvocable: true }
  const readSkill = async (def) => {
    const { description, body } = parseSkillMarkdown(await readFile(def.url, 'utf8'))
    return {
      name: def.name,
      description,
      invocation,
      source: 'bundled',
      provider: providerName,
      resourceBase,
      content: body.replaceAll('{{scriptsDir}}', scriptsDir),
    }
  }
  /* Wait for the skills service instead of reading it once during apply:
     newer hosts can activate the registry after this plugin's row. */
  ctx.inject(['skills'], (skillCtx) => {
    const skills = skillCtx.skills
    skillCtx.effect(() => skills.registerProvider(() => ({
      name: providerName,
      list: async () => {
        const out = []
        for (const def of SKILL_DEFS) {
          const { name, description } = await readSkill(def)
          out.push({
            name,
            description,
            invocation,
            source: 'bundled',
            provider: providerName,
            resourceBase,
            rank: 600,
            locator: def.url,
          })
        }
        return out
      },
      get: async (candidate) => {
        const def = SKILL_DEFS.find(entry => entry.name === candidate.name)
        if (def === undefined) return undefined
        return readSkill(def)
      },
    })), 'dsh-updater: bundled skills')
  })
}

export function apply(ctx) {
  let cache = null

  /**
   * Read the newest version per channel. The published list decides (see
   * {@link pickChannels}); dist-tags only fill in a value the list lacks, and
   * they are what the panel falls back to when the registry cannot be reached.
   */
  const lookup = async () => {
    if (cache !== null && Date.now() - cache.at < LOOKUP_TTL_MS) return cache.value
    const value = { rc: null, alpha: null, error: null }
    try {
      let tags = {}
      try {
        const { stdout } = await run(
          'npm', ['view', '@deepseek-ai/dsh', 'dist-tags', '--json'],
          { timeout: LOOKUP_TIMEOUT_MS },
        )
        tags = JSON.parse(stdout)
      } catch { /* the version list below still decides */ }
      let versions = []
      try {
        const { stdout: all } = await run(
          'npm', ['view', '@deepseek-ai/dsh', 'versions', '--json'],
          { timeout: LOOKUP_TIMEOUT_MS },
        )
        const parsed = JSON.parse(all)
        if (Array.isArray(parsed)) versions = parsed
      } catch (error) {
        /* Without the list, the tags are all there is. */
        if (Object.keys(tags).length === 0) throw error
      }
      const picked = pickChannels(versions, tags)
      value.rc = picked.rc
      value.alpha = picked.alpha
    } catch (error) {
      value.error = String(error?.shortMessage ?? error?.message ?? error).slice(0, 300)
    }
    cache = { at: Date.now(), value }
    return value
  }

  /**
   * The workspace the upgrade session belongs to. Prefer the workspace titled
   * `test` (or whose directory is named `test`), then fall back to the
   * registry's first entry as before. `undefined` leaves the caller to fall
   * back to a cwd.
   */
  const pickWorkspace = () => {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') return undefined
    try {
      const all = registry.list()
      if (!Array.isArray(all) || all.length === 0) return undefined
      const byName = (workspace) => {
        if (workspace?.title === 'test') return true
        // DSH 0.4 removed Workspace.path; resolve the directory through the
        // workspace's default environment, keeping the old field as fallback.
        let directory = workspace?.path
        if (typeof directory !== 'string' || directory === '') {
          const environmentId = workspace?.defaultEnvironmentId
          if (environmentId !== undefined) {
            try { directory = registry.environments?.mainDirectory?.(environmentId) } catch {}
          }
        }
        return typeof directory === 'string' && basename(directory) === 'test'
      }
      return all.find(byName) ?? all[0]
    } catch { return undefined }
  }

  const statusResource = async (request, rawResponse) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse(405, { ok: false, error: 'method not allowed' })
    }
    const url = new URL(request.url, 'http://localhost')
    if (url.searchParams.get('force') === '1') cache = null
    try {
      const facts = await withDeadline(installFacts(), ROUTE_DEADLINE_MS, 'install lookup timed out')
      const { version, root } = facts
      const newest = await lookup()
      return jsonResponse(200, {
        ok: true,
        installed: version,
        installRoot: root,
        rc: newest.rc,
        alpha: newest.alpha,
        rcUpdate: newest.rc !== null && compareVersions(newest.rc, version) > 0,
        alphaUpdate: newest.alpha !== null && compareVersions(newest.alpha, version) > 0,
        error: newest.error,
      })
    } catch (error) {
      return jsonResponse(200, {
        ok: false,
        error: String(error?.message ?? error).slice(0, 400),
      })
    }
  }

  /**
   * The instruction handed to the new session. Short on purpose: the skill owns
   * the procedure, and the Agent is expected to adapt when the machine disagrees
   * with it. Everything here is context the Agent cannot discover cheaply.
   */
  const upgradePrompt = ({ channel, target, installed }) => [
    `用 \`dsh-upgrade\` skill 把 DeepSeek Harness 升级到 \`${target}\`（${channel === 'alpha' ? '预发布通道，含 rc' : '正式版通道，rc'}）。`,
    '',
    `- 当前已安装：${installed}`,
    `- 目标版本：${target}`,
    '',
    '按这个顺序做：',
    '1. 先 `--dry-run` 预检，把影响面告诉我：待恢复的本地补丁、profile 里已装的插件、会话数据量。',
    '2. 等我说「继续」再真正升级，升级前做好备份。',
    '3. 升级后重打本地补丁并校验（`--step repatch`）。',
    '4. 结尾告诉我：需要我做什么（刷新页面等），以及哪里可能还要人工确认。',
    '',
    '如果预检发现脚本锚点找不到、npm 不可达、目标版本不存在，停下来告诉我原因，不要猜着改文件。',
  ].join('\n')

  /**
   * Open a session in the default workspace and seed it with the prompt.
   *
   * Session creation goes through `sessionController.create` — the same entry
   * the New Session button uses — so cwd resolution, preset selection, and
   * workspace attachment stay owned by DSH instead of being reimplemented here.
   *
   * On any failure this returns the prompt anyway: the panel then shows it for
   * manual use. A version bump can legitimately change this API surface, and
   * refusing to help at exactly that moment would be the worst behaviour.
   */
  const startResource = async (request, rawResponse) => {
    ctx.logger?.debug?.('[dsh-updater] start request method=%s hasBody=%s', request?.method, typeof request?.json === 'function')
    if (request.method !== 'POST') return jsonResponse(405, { ok: false, error: `method not allowed: ${request.method}` })
    let body
    try {
      body = await request.json()
    } catch {
      return jsonResponse(400, { ok: false, error: 'invalid JSON body' })
    }
    const channel = body?.channel === 'alpha' ? 'alpha' : 'rc'
    let installed = null
    try { installed = (await installFacts()).version } catch { /* reported below */ }
    const newest = await lookup()
    const target = channel === 'alpha' ? newest.alpha : newest.rc
    if (target === null) {
      return jsonResponse(200, {
        ok: false,
        reason: 'could not resolve a target version from npm',
        error: newest.error,
        prompt: null,
      })
    }
    const prompt = upgradePrompt({ channel, target, installed: installed ?? '未知' })

    const controller = ctx.get('sessionController')
    if (controller === undefined) {
      return jsonResponse(200, { ok: false, reason: 'sessionController is unavailable on this Host', prompt })
    }
    try {
      /*
       * Open the upgrade session through the SCHEDULER rather than by composing
       * an Agent here. The schedule service owns the whole chain that a session
       * needs — reserving the id, `sessionController.create`, then activating
       * the Agent via `schedule/resolve-agent` — and it is the same code path
       * the "new session" button ultimately relies on. Reimplementing it inline
       * misses the activation step: creation succeeds but the Agent never
       * starts, and the first prompt dies in runTurn on `signal.throwIfAborted`.
       *
       * A one-shot far-future timing is used only to satisfy the create
       * contract; `run` fires the delivery immediately, then the task is
       * deleted so the automation list stays empty.
       */
      const schedule = ctx.get('schedule')
      if (schedule === undefined) {
        return jsonResponse(200, { ok: false, reason: 'the schedule service is unavailable', prompt })
      }
      const workspace = pickWorkspace()
      const cwd = workspace?.path ?? process.cwd()
      const created = await schedule.create({
        title: `${SCHEDULE_TITLE} ${channel === 'alpha' ? 'alpha' : 'rc'} ${target}`,
        prompt,
        /* One hour out: far enough that the timer cannot fire on its own before
           `run` executes, near enough to stay a valid future occurrence. */
        timing: { kind: 'after', after_seconds: 3600 },
        /* `new_once` reserves the Session id at create time, and after `run`
           the returned target has become `{ kind: 'session', sessionId }`.
           That is how the panel knows which Session to switch to. */
        target: { kind: 'new_once', create: { cwd } },
      })
      if (created === undefined || created.id === undefined) {
        return jsonResponse(200, { ok: false, reason: 'the schedule service returned no task', prompt })
      }
      const ran = await schedule.run({ id: created.id })
      const sessionId = ran?.target?.kind === 'session'
        ? ran.target.sessionId
        : created.target?.kind === 'new_once'
          ? created.target.sessionId
          : undefined
      /* Best-effort cleanup: the delivery is already queued, so a failed delete
         leaves a spent one-shot task behind rather than losing the upgrade.
         `run` bumps `updatedAt`, so the create-time revision no longer matches;
         omitting `expectedUpdatedAt` is what makes the delete land. */
      let cleanup = 'deleted'
      try {
        /* Passing the new Session as the acting Session suppresses the
           `schedule/changed` ("task deleted") user notice that would otherwise
           be injected into the upgrade Session right after its prompt. */
        const removed = await schedule.edit({ id: created.id, action: 'delete' }, sessionId)
        if (removed !== undefined && removed.code !== undefined) cleanup = `not deleted: ${removed.code}`
      } catch (error) {
        cleanup = `not deleted: ${String(error?.message ?? error).slice(0, 160)}`
      }
      return jsonResponse(200, {
        ok: true,
        taskId: created.id,
        ...(sessionId === undefined ? {} : { sessionId }),
        workspace: workspace?.title ?? null,
        target,
        cleanup,
        prompt,
      })
    } catch (error) {
      return jsonResponse(200, {
        ok: false,
        reason: String(error?.message ?? error).slice(0, 400),
        prompt,
      })
    }
  }

  /*
   * Route registration contract (dsh-host-webserver):
   *   - `resource` routes answer ONLY GET/HEAD — any other method is refused
   *     with 405 before the handler runs, so a POST route must not use it.
   *   - `handler` routes receive the raw node (req, res) and own the response
   *     themselves, for any method.
   * Supplying both keys makes the router match the `resource` branch first and
   * reject POST, which is why only `handler` is registered here.
   */
  /* A Response body is a ReadableStream, which res.end() cannot take; read it
     to text first. Content-Length is recomputed because the header from the
     Response may be absent or describe a different encoding. */
  const writeResponse = async (res, response) => {
    if (res.headersSent || res.writableEnded) return
    const text = await response.text()
    const headers = Object.fromEntries(response.headers)
    delete headers['content-length']
    headers['content-length'] = String(Buffer.byteLength(text))
    res.writeHead(response.status, headers)
    res.end(text)
  }

  /** Read the JSON body from a raw request, bounded and tolerant of an empty body. */
  const readJsonBody = async (req) => {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 64 * 1024) throw new Error('request body too large')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  /**
   * Adapt a handler written against a web Request to the raw (req, res) form
   * the webserver actually calls. The Request is reconstructed from the node
   * request so the handler body stays transport-agnostic.
   */
  const asHandler = (fn) => async (req, res) => {
    const url = `http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
    /* The body is parsed once here; Request carries no stream, and `json()`
       is overridden so the handler reads the same value. */
    const parsed = hasBody ? await readJsonBody(req).catch(() => ({})) : {}
    const request = new Request(url, { method: req.method, headers: req.headers })
    Object.defineProperty(request, 'json', { value: async () => parsed })
    const response = await fn(request)
    await writeResponse(res, response)
  }

  const route = (path, fn) => ({ kind: 'exact', path, handler: asHandler(fn) })

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register(route(STATUS_PATH, statusResource)), 'dsh-updater: status route')
    webCtx.effect(() => webCtx.webServer.register(route(START_PATH, startResource)), 'dsh-updater: start route')
  })

  registerSkills(ctx)
}
