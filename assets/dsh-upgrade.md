---
name: dsh-upgrade
description: 升级本机全局安装的 DSH（@deepseek-ai/dsh）并恢复升级会覆盖的本地补丁。当用户说升级 dsh、更新 dsh 版本、dsh 出新版了、想换到 alpha/预发布通道、升级后界面出问题想回退，或问升级 dsh 要注意什么时使用。会自动预演影响面（当前版本、待恢复补丁、profile 插件、会话数据），执行升级后重打补丁并校验。
---

# DSH 升级

把「升级 DSH」从一次赌运气的手工操作，变成有预演、有备份、有事后校验的固定流程。

## 为什么不能只敲 `npm i -g`

本机 DSH 有三类东西会在升级时出问题：

| 类别 | 风险 | 本脚本的处理 |
|---|---|---|
| **包内本地补丁** | `npm i -g` 直接覆盖整个包目录，权限菜单补丁必丢 | 升级前记录哪些补丁在场，升级后自动重打 |
| **profile 插件** | `~/.dsh/profiles/web` 下 14 个插件各自 pin DSH peer 范围，新版本可能不兼容，表现为侧边栏 405、面板空白 | 只报告不擅动；升级后界面异常时优先查这里 |
| **会话数据** | `~/.dsh/sessions` 有几十 GB 级数据，旧格式日志在新版本可能加载失败 | 只统计不默认复制；需要快照时加 `--backup-sessions` |

## 用法

脚本随 dsh-updater 插件安装（插件 `assets/scripts/` 目录），不依赖 cwd：

```bash
S={{scriptsDir}}/upgrade.mjs

# 0) 先预演：看会改什么、目标版本是什么（不写任何东西）
node $S --dry-run

# 1) 完整流程：预演 → 备份 → 升级 → 重打补丁 → 校验
node $S

# 只跑某一步
node $S --step preflight
node $S --step backup
node $S --step upgrade
node $S --step repatch
node $S --step verify
```

### 常见场景

```bash
# 升到 npm 上的 latest（默认行为）
node $S

# 升到指定版本
node $S --target 0.2.3-alpha.3

# 走预发布通道（自动取最新的 -alpha/-rc）
node $S --channel alpha

# 升级时顺带复制一份会话快照（慢，但保险）
node $S --backup-sessions

# 已经升级完了，只想补打补丁
node $S --step repatch
```

## 脚本做了什么

1. **preflight**：读当前版本、安装根目录（走 `which dsh` 解析，不写死 nvm 版本）、
   哪些补丁在场、profile 插件清单（标出 `link:` 本地链接与 `github:` git 源）、会话数量与体积。
2. **backup**：把 profile 的 `package.json` / `pnpm-lock.yaml` / `cordis.patch.yml` / `cordis.yml`
   存到 `~/.dsh/upgrade-backups/<时间戳>/`，并写一份 `plan.json` 记录版本与补丁清单。
3. **upgrade**：`npm install -g @deepseek-ai/dsh@<target>`，装完**复核版本号**（不是装完就算成功）。
4. **repatch**：只对升级前**确实打过**的补丁调用各自的 skill 脚本重打；原本没打补丁的安装不会被改动。
5. **verify**：版本、每个补丁是否在场、被改文件的语法校验。

## 升级后必做

1. **重启 DSH 宿主**（`systemctl --user restart dsh-web`，或在 DSH 里点重启）。
   `npm i -g` 只替换了磁盘上的包，正在运行的宿主还是旧版本；不重启会出现
   「浏览器加载新 client bundle、旧宿主给旧 boot manifest」——
   表现为插件全部 `require("react") missed the module table`、界面大面积空白。
2. **刷新 DSH 网页（F5）**——浏览器缓存的是 client bundle，前端改动必须重新加载页面才可见。

## 出问题怎么办

**界面局部坏（侧边栏 405 / 面板空白 / 菜单位置怪）**
先判断是哪一层：

```bash
# 补丁是不是丢了
node {{scriptsDir}}/patch-permission-menu.mjs --dry-run

# 插件版本对不对
cat ~/.dsh/profiles/web/package.json
```

历史经验：`dsh-better-sidebar` 曾因 inject 字段改名导致宿主半边永久 pending，
表现为侧边栏文件浏览全 405（405 空体 = 宿主 SPA 静态兜底；插件正常应答会是 JSON）。
这类问题的解法是**升插件**而不是升 DSH。

**整个界面起不来**
回退 DSH 版本：

```bash
npm i -g @deepseek-ai/dsh@<旧版本>
node $S --step repatch
```

profile 配置回退用备份目录里的 `profile-*.yml`。

**旧会话打不开**
见 MEMORY 里记录的 v0 session 格式迁移问题；修复脚本 `~/projects/test/dsh-fix/repair-v0-sessions.mjs`。

## 已知补丁清单

`upgrade.mjs` 里的 `PATCHES` 常量维护需要重打的补丁。目前有四项：

| id | 内容 | 脚本（随插件打包） |
|---|---|---|
| `permission-menu` | 权限菜单定位（`display:contents` 让 `anchor()` 失效） | `{{scriptsDir}}/patch-permission-menu.mjs` |
| `deepseek-sse-drain` | `dsh-llm-deepseek` 在 `message_stop` 后先读完 SSE 再断开，避免网关把已完成的请求记成 `client disconnected` FAILED | `{{scriptsDir}}/apply-deepseek-sse-drain.mjs` |
| `sidebar-panel-pins` | 左侧栏「图钉」取消固定后刷新即恢复；改为存 `localStorage` 的 `dsh.sidebar.unpinnedPanels` | `{{scriptsDir}}/patch-sidebar-pins.mjs` |
| `main-panel-header` | `dsh-client-ui-layout`：每个非会话主面板顶部加一条壳子级标题行（含左箭头图标按钮，点击 `selectPanel(null)` 返回会话，`aria-label`/`title` 为本地化「返回会话」；标题取侧栏标签），并声明 `main.header` keyed 槽供面板追加操作 | `{{scriptsDir}}/patch-main-header.mjs` |

以后若还有其他包内本地修改，在 `PATCHES` 里加一条：`package`（`@deepseek-ai/<name>`）、
`files`（该包内承载标记的文件）、`marker`（探测在场与否的文本）、`script`（幂等补丁脚本），
需要给脚本传参时再加 `args(env)`。

## 注意

- 本机同时存在 **v22 和 v24 两个 nvm 前缀各装一份 DSH**，脚本只动 `which dsh` 指向的那份。
  如果换过 node 版本，先确认 `which dsh`。
- `npm i -g` 会连包内的 `*.bak-*` / `*.prepatch` 备份一起删掉，所以升级后是「重新打」
  而不是「先回退再打」。
- 上游修好权限菜单 bug 后，`PATCHES` 里那条应该删掉，脚本会自然变成纯粹的版本升级工具。
