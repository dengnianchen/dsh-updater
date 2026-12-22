---
name: dsh-patch-permission-menu
description: 在升级 DSH 之后重打「权限菜单定位」补丁（composer 里「工作区内修改」等权限预设菜单错位/跑出视口）。当用户说更新了 dsh、升级完 dsh、菜单又跑偏了、权限菜单位置不对、要重打补丁，或问升级后哪些本地修改会丢时使用。也用于回退该补丁或检查补丁是否还在。
---

# DSH 权限菜单定位补丁（升级后重打）

## 什么时候需要它

**每次**用 `npm i -g @deepseek-ai/dsh`（或任何方式重装）升级 DSH 后，这个补丁都会被覆盖掉。
升级完如果没有重打，composer 里点「工作区内修改」会再次出现菜单错位，表现为：

- 菜单飘到对话中部 / 页面左上角，离自己的 chip 很远
- 窗口某些尺寸下菜单**完全看不见**（chevron 已翻转，说明它是打开的）
- 新会话（hero 态）正常，**有历史内容的会话**才坏

最后这条是最好的快速判断依据：新会话正常、老会话错位 = 就是这个 bug。

## 根因（一句话）

DSH 把 composer 的每个 slot 包在 `display: contents` 层里。该层不生成盒子，所以 `Menu.module.css` 里
`.portal` 的 `anchor(left)` / `anchor(top)` 解析不出值，退回 initial 值后卡片被 `top/bottom/left/right:12px`
同时钉在四条边上 —— 落点取决于可用高度，所以**症状随窗口大小变化**，看起来像随机。

修法：让 `PermissionSelect` 自己量 trigger 的 rect，把结果写成 CSS 变量，用一个覆盖类压掉 `anchor()` 的四边。

## 用法

脚本随 dsh-updater 插件安装（插件 `assets/scripts/` 目录），不依赖 cwd：

```bash
# 1) 先看要改什么（不写盘）
node {{scriptsDir}}/patch-permission-menu.mjs --dry-run

# 2) 打补丁
node {{scriptsDir}}/patch-permission-menu.mjs

# 3) 让浏览器重新加载 bundle
#    刷新 DSH 网页即可（F5）；只重启 Host 不够，浏览器缓存的是 client bundle

# 回退
node {{scriptsDir}}/patch-permission-menu.mjs --restore
```

脚本会自动定位当前启用的 DSH（走 `which dsh` 解析真实路径），**不写死 node/nvm 版本**——
本机同时有 v22 和 v24 两个 nvm 前缀各装了一份 DSH，只有 `which dsh` 指向的那份有用。
它也兼容两种依赖布局：全局安装是**嵌套**（`dsh/node_modules/<pkg>`），本地 npm 安装是**扁平提升**（同级）。

需要指定其他安装时：`node {{scriptsDir}}/patch-permission-menu.mjs --path <dsh 包根目录>`。

## 成功标准

脚本跑完应以 `all good.` 结束，并且 `verify:` 段三项全 ok：

- `source carries the fix`
- `runtime bundle carries the fix`
- `bundle syntax valid`

三项任一 FAIL，说明上游改了结构，**不要盲目重试**——先看它报的「找不到的锚点」再去读实际文件。

## 改动的文件

包：`@deepseek-ai/dsh-client-ui-permission-presets`

| 文件 | 改什么 |
|---|---|
| `src/client/PermissionSelect.tsx` | 加 `triggerRef` + `useLayoutEffect` 量取，`Menu` 加 `listClassName`，button 加 `ref` |
| `src/client/PermissionSelect.module.css` | 追加 `.menuAnchored` 覆盖规则 |
| `lib/client.js` | 运行时真正加载的压缩产物，同步打（含 CSS 字符串内联 + CSS module 导出表 + 组件 hook） |

首次打补丁会在同目录生成 `*.prepatch` 备份，`--restore` 用它们回退。**升级后备份会被一起删掉**，
所以升级后是「重新打」而不是「回退再打」。

## 两个容易踩的坑

1. **TDZ**：`useLayoutEffect` 必须放在 `const [open, setOpen] = useState(false)` **之后**。
   放前面会报 `Cannot access 'open' before initialization`，症状是**整个权限 chip 从页面消失**
   （不是菜单错位）。脚本已按正确顺序插入，手改时注意。
2. **CSS module 哈希前缀**（如 `iWlSmW_`）随构建变化，脚本会从 bundle 里动态探测，
   不要手抄上一版的哈希值。

## 验证是否修好

刷新页面后，在**有历史内容的会话**里点 composer 左下角的权限 chip：

- 菜单应紧贴在 chip **正上方**，左边缘对齐，四项完整可见
- 换个窗口尺寸（比如把窗口拉窄/压矮）再点一次，位置仍应跟随 chip

## 上游状态

这是上游缺陷，已在 GitHub Discussion 反馈（`deepseek-ai/deepseek-harness`）。
相关讨论：#13577 报的是「浏览器不支持 CSS anchor positioning」（Firefox ≤146）；
本条是**不同的失效面**：Chromium 支持 anchor 但 `display: contents` 让它解析失败。
上游修好之后，本 skill 可以废弃——判断方法：重装后不打卡片能否正确跟随 chip。

## 相关材料

- 复现证据与 issue 草稿：`~/projects/test/dsh-issue/`
- 隔离验证环境（干净 DSH 副本，跑在独立 `DSH_HOME` 与端口）：`~/projects/test/dsh-issue/{home,node_modules}`
- 结论文档：`mnemon` 里的「权限菜单定位修复实测」
