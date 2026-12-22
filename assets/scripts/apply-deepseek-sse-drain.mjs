#!/usr/bin/env node
/**
 * Patch DSH's DeepSeek Messages adapter so it drains the SSE response after
 * `message_stop` instead of aborting the fetch immediately.
 *
 * Why: DSH's `translate()` returns as soon as `message_stop` arrives, and the
 * adapter's `generate()` aborts the fetch in its `finally`. The gateway is
 * still finishing its response for another ~100ms after `message_stop`, so it
 * observes the client disconnect and records
 * "client disconnected before the request completed" (status FAILED) for a
 * request that actually completed and was billed. Reading to EOF lets the
 * gateway record SUCCEEDED.
 *
 * The patch is idempotent and backs up the originals (`*.orig`). An upgrade
 * of DSH overwrites the package, so re-run this script after upgrading.
 *
 * Usage: node apply-deepseek-sse-drain.mjs [path/to/dsh-llm-deepseek]
 */
import { readdir, readFile, writeFile, copyFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const REL = 'lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm-deepseek'

async function* findPackages() {
  if (process.argv[2] !== undefined) {
    yield process.argv[2]
    return
  }
  const versions = join(homedir(), '.nvm', 'versions', 'node')
  let found = 0
  for (const version of await readdir(versions).catch(() => [])) {
    const candidate = join(versions, version, REL)
    try {
      await stat(candidate)
      found += 1
      yield candidate
    } catch { /* this node version has no dsh */ }
  }
  if (found === 0) throw new Error('dsh-llm-deepseek not found; pass its path as the first argument')
}

const LIB_OLD = `\t\t\tyield {
\t\t\t\ttype: "usage",
\t\t\t\tusage
\t\t\t};
\t\t\tyield {
\t\t\t\ttype: "finish",`
const LIB_NEW = `\t\t\tyield {
\t\t\t\ttype: "usage",
\t\t\t\tusage
\t\t\t};
\t\t\t// 等上游把响应写完再结束：message_stop 之后网关还要 ~100ms 才结束响应，
\t\t\t// 立刻断开会被记成 "client disconnected before the request completed"。
\t\t\ttry {
\t\t\t\tfor await (const _tail of events) { /* drain */ }
\t\t\t} catch { /* 响应已完整，尾部错误不影响结果 */ }
\t\t\tyield {
\t\t\t\ttype: "finish",`

const SRC_OLD = `      yield { type: 'usage', usage }
      yield { type: 'finish', reason, replayState: replayState(model, [...blocks.values()].map(block => block.replay)) }`
const SRC_NEW = `      yield { type: 'usage', usage }
      // 等上游把响应写完再结束：message_stop 之后网关还要 ~100ms 才结束响应，
      // 立刻断开会被记成 "client disconnected before the request completed"。
      try {
        for await (const _tail of events) { /* drain */ }
      } catch { /* 响应已完整，尾部错误不影响结果 */ }
      yield { type: 'finish', reason, replayState: replayState(model, [...blocks.values()].map(block => block.replay)) }`

for await (const root of findPackages()) {
  for (const [file, oldText, newText] of [
    [join(root, 'lib/index.js'), LIB_OLD, LIB_NEW],
    [join(root, 'src/translate.ts'), SRC_OLD, SRC_NEW],
  ]) {
    const text = await readFile(file, 'utf8')
    if (text.includes(newText)) {
      console.log('already patched:', file)
      continue
    }
    if (!text.includes(oldText)) throw new Error(`unexpected file content, refusing to patch: ${file}`)
    await copyFile(file, file + '.orig')
    await writeFile(file, text.replace(oldText, newText))
    console.log('patched:', file)
  }
}
