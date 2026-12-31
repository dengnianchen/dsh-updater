# DSH 更新 · @dyapple/dsh-updater

在「设置 → 通用」的版本号下面多一个**检查更新**入口：打开设置面板时自动查询 npm 上的最新版本，有新版就给一个更新按钮，点它在一个新会话里通过 `dsh-upgrade` 技能完成升级。

> A DeepSeek Harness plugin that adds a **check for updates** row under the version line in Settings → General. It reports state only; the upgrade runs in a new session through the `dsh-upgrade` skill.

## 为什么是「插件 + 技能」而不是纯脚本

升级会改动安装目录里的文件，而版本一变，这几件事都可能跟着变：

- npm 的安装布局（全局安装是嵌套 `dsh/node_modules/...`，本地安装是扁平提升）
- 本地补丁要改哪个文件、锚点长什么样
- 已经装的插件还能不能兼容这个版本
- 会话创建 API 本身（0.2.1 和 0.2.2 就完全不同）

写死的脚本在第一次版本变化时就会失效，而且是**静默失效**——它会按旧假设去改新文件。所以插件只负责**检测和入口**，真正的升级交给 `dsh-upgrade` 技能：Agent 会先跑预检，看清楚这台机器上到底是什么情况，再动手。

这个技能（`dsh-upgrade`）以及它的四个本地补丁脚本（权限菜单定位、DeepSeek SSE drain、左侧栏图钉持久化、主面板标题行）**随插件一起打包**在 `assets/` 下，安装插件后由 skills 服务自动注册，任何工作区都能加载 `dsh-upgrade`，不再依赖某个工作区的 `.dsh/skills` 目录。

## 安装

DSH 插件页 → **添加插件**，填入：

```
github:dengnianchen/dsh-updater#v0.1.12
```

或者让 Agent 用 `plugin_manager`：

```text
plugin_manager action=install_bundle target=github:dengnianchen/dsh-updater#v0.1.12
```

装完刷新页面（F5）。插件页在「设置 → 通用」最底部、当前版本号的下方。

## 用法

1. 打开「设置 → 通用」，滚到最底部
2. 面板会自动检查一次版本（结果缓存 10 分钟）
3. 选通道：**正式版 (rc)** 或 **预发布（含 rc）**，下拉框里会直接显示各通道的版本号
4. 有新版时「更新」可用，点它

点更新后会有两种结果：

- **自动开好了会话**——设置面板自动关闭并切到新会话，新会话已经带着升级指令开始跑，标题形如 `DeepSeek Harness 升级 rc 0.2.2-rc.5 · 12-02 08:53`。看它的预检结论。
- **没能自动开**——面板会显示一段提示词和「复制」按钮。手动新建一个会话粘贴进去即可，指令内容是一样的。

升级会话会在标题（或目录名）为 `test` 的工作区下发起；没有这个工作区时回退到工作区列表第一项。新会话的 cwd 与 Workspace 归属都取自该工作区，所以它会出现在 `test` 的会话列表里。

第二种是刻意的降级路径：会话创建 API 在版本之间不稳定，与其在恰好要升级的时候因为一次 API 变化而完全帮不上忙，不如退回「把该做的事告诉人」。

## 它不会自己动手升级

插件里没有任何 `npm install`。点更新只做两件事：查版本、开一个会话把指令递过去。真正执行升级的是那个会话里的 Agent，而且 `dsh-upgrade` 技能要求它**先 `--dry-run` 预检、等用户确认后再升级**。

## 实现要点

| 部分 | 做法 |
|---|---|
| Host 半 | 两条同源 HTTP 路由：`GET /api/dsh-updater/status`、`POST /api/dsh-updater/start` |
| Client 半 | 注册 `settings.general.group.updates.item`，`order: 102`（紧跟 `current-version` 的 101，位于“版本与更新”分组最下面） |
| 版本探测 | 从 `process.argv[1]` 推导**当前运行**的 DSH 包根，再解析符号链接；失败才回退 `which dsh` |
| 开会话 | 借 `ctx.schedule` 建一个 `target.kind:'new_once'` 的一次性任务并立即 `run()`，用完删除；`run()` 返回的 `target.sessionId` 就是新会话 id |
| 工作区 | 在 `workspaceRegistry.list()` 里优先选标题/目录名为 `test` 的工作区，找不到时取第一项 |
| 跳转 | 成功后用 primitives 的 `closeTopModal(document)` 关闭设置，再调 `uiWorkspace.openSession(sessionId)` 切到会话 |

### 几个不显然的地方

**为什么开会话要走调度器。** 直接 `sessionController.create()` 只建出空壳会话，Agent 没有被激活，第一次 prompt 就会崩在 `runTurn` 的 `signal.throwIfAborted`。调度器内部是 `create` → `activate` → `resolveAgent` 的完整链路，让它代劳比自己拼装可靠得多。

**为什么路由只能用 `handler`。** `dsh-host-webserver` 的 `resource` 路由**只应答 GET/HEAD**，其它方法在进入 handler 之前就被 405 拒掉。POST 必须注册成 `handler`，它拿的是原生 `(req, res)`，要自己写响应。

**为什么删任务不带 `expectedUpdatedAt`。** `run()` 会更新任务的 `updatedAt`，拿创建时的版本号去删会返回 `schedule_conflict`——而且是「返回成功但没删掉」这种最难查的形态。

**为什么版本探测不用 `which dsh`。** 从本地副本启动的实例（测试用）和全局安装可能不是同一个版本，`which dsh` 会报错的那一个。

**为什么通道不按 dist-tag 取。** 上游会把新的 rc 线先发在 `next` 下、`latest` 还停在上一条线。0.3.0-rc.1 就是这种情况：`latest`=0.2.2-rc.5、`next`=0.3.0-rc.1、`alpha`=0.3.0-alpha.1。只读 `latest` 会把正式版报成 0.2.2-rc.5。现在按**版本号本身**分类取各自最大值，dist-tag 只作为兜底。

**两个通道的边界。** 正式版 = 纯版本号与 `-rc.*`；预发布 = **所有**带预发布后缀的版本（含 rc）。rc 本身就是预发布，早先只把 `-alpha` 当预发布，导致预发布通道给出 `0.3.0-alpha.1` 而正式版是 `0.3.0-rc.1`——选预发布等于降级。现在预发布目标另有一层下限：不低于正式版目标，因此选它永远不是降级；当出现更新的 alpha（如 `0.4.0-alpha.1`）时，预发布会正确地比正式版更新。

## 状态

Alpha。在 `0.2.2-rc.1` 和 `0.2.2-rc.5` 上验证过：检测、通道切换、开会话、Agent 加载技能并执行只读预检、任务用完即删。

**已知限制**：`0.2.1` 上自动开会话会失败并走降级路径（那版的会话创建 API 不同）。降级路径本身可用。

## 变更

- `0.1.12` — 检查更新入口放回「设置 → 通用」页签最底部：“版本与更新”分组当前版本号下方（`settings.general.group.updates.item`，order 102），移除插件面板设置块；恢复原有安装兼容范围。

- `0.1.11` — 检查更新入口从「设置 → 通用」迁移到插件面板「DSH 更新 → 设置」页签（`plugins.bundle.settings`，移除 `settings.general.item`）；声明 DSH `>=0.4.0-rc.1`。

- `0.1.10` — 适配 DSH 0.4：工作区标题匹配继续按标题 `test`，目录名兜底改用默认环境主目录（`Workspace.path` 已移除），并保留旧版 `path` 回落。

- `0.1.9` — 修复在 DSH 0.3.0-rc.5 上 `dsh-upgrade` / `dsh-patch-permission-menu` 内置技能没有注册的问题（改用 `ctx.inject(['skills'])` 等待 skills 服务就绪）；一次性调度任务清理时不再向新建会话注入「定时任务已删除」通知。

- `0.1.8` — 点击更新成功后自动关闭设置面板并切到新建的升级会话；升级会话改在 `test` 工作区发起（原来取工作区列表第一项，总是 agent_centric），会话返回 `sessionId` 供客户端跳转。

- `0.1.7` — 主面板标题行的返回按钮改为纯图标（左箭头，28×28），不再显示「返回会话」文字；`aria-label`/`title` 仍提供本地化的「返回会话」无障碍文案。

- `0.1.6` — 新增 `patch-main-header.mjs`：给所有主面板（含官方「插件」「自动化任务」）顶部加壳子级标题行与「返回会话」按钮，面板内容不再重复消耗顶部安全留白；同时声明 `main.header` keyed 槽（键=主面板 id）供插件在标题行追加操作。`upgrade.mjs` 的 `PATCHES` 与 `dsh-upgrade` 技能已登记。

- `0.1.5` — 把 `dsh-upgrade` / `dsh-patch-permission-menu` 技能与补丁脚本并入插件包（`assets/`），由 skills 服务注册为 bundled skill；`upgrade.mjs` 的补丁脚本路径改为相对插件自身定位。

- `0.1.4` — 预发布通道改为「最新预发布（含 rc）」，并以下限保证不低于正式版目标；修掉选预发布反而降级的问题。

- `0.1.3` — 通道改按版本号分类，修掉新 rc 线发在 `next` 下时被漏报的问题（`latest`/`next`/`alpha` 三分支下曾把 0.3.0-rc.1 报成 0.2.2-rc.5）。
- `0.1.2` — `package.json` 版本与实际 tag 对齐。
- `0.1.1` — 客户端模块 id 改为包名，修掉重命名后设置行消失的问题。

## 开发

```bash
# 本地目录安装到沙箱，改完重启沙箱宿主生效
dsh plugin --profile web add link:~/projects/dsh-plugins-dev/dsh-updater

# 发版：打 tag 后按 tag 安装
git tag v0.1.9 && git push origin v0.1.9
```

## License

MIT
