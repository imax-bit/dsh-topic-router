# dsh-topic-router · 话题路由器

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

一个 [DeepSeek Harness](https://github.com/deepseek-ai)（DSH）的轻量插件：在消息发送前判断当前话题，把消息**静默地**留在当前会话、转到已有会话，或新建一个后台会话；**不切换当前界面，也不抢占输入焦点**。

> 当前版本：`0.1.0`。本项目是 DSH 插件源码仓库；`dsh-topic-router` 也是它在 DSH profile 中的插件包名。

## 特性

- **三条路由**：`current`（当前话题）、`existing`（已有会话）、`new`（新建后台会话）。
- **静默后台**：被路由的消息直接发送到目标会话的后台任务，当前窗口标题、侧边栏选中项和输入焦点都保持不变。
- **发送前预判**：输入时防抖提前分类，真正发送时复用结果；相同消息 60 秒内不重复分类。
- **响应速度**：候选会话从客户端内存快照读取，不为每次预判额外调用列表 RPC；分类使用低推理强度、温度 0、最多 300 token。
- **中文输入友好**：输入法组合中的中间态不触发预判；按下发送时取消防抖中的过期预判。
- **可配置的辅助模型**：通过 DSH 辅助模型槽位 `topic-router` 配置；默认使用轻量辅助模型，也可在设置中调整。
- **明确的反馈**：底部状态条显示“已发送到后台会话「标题」”或“已新建会话「标题」并发送”，仅在用户点击“查看”时才跳转。
- **误建会话可纠正**：插件新建后台会话时会记住原会话。在该会话里输入“关联回去 / 并回原会话”，或在状态条点击 **并回原会话**，会把这次的文字问答并入原会话、回到原会话，并归档误建的会话；点按钮旁的 **▾** 可从任意已有会话中另选目标。
- **失败回退**：分类超时/失败或后台投递失败时，消息留在当前会话发送，不会丢失；`/` 开头的指令不拦截。
- **热更新友好**：插件重载时自动清理旧版本遗留的发送拦截器，避免重复判断或重复投递。
- **测试覆盖**：客户端 19 组场景 + 合并核心 6 组 + 宿主合并 7 组测试，全部离线可运行（仅依赖 Node.js 内置模块）。

## 工作方式

```mermaid
flowchart LR
  A[用户按下发送] --> B{本地短句/显式指令?}
  B -- 是 --> C[直接在当前会话发送]
  B -- 否 --> D[使用预判结果或请求分类模型]
  D --> E{target}
  E -- current --> C
  E -- existing --> F[保留目标会话引用并后台发送]
  E -- new --> G[新建后台会话并发送]
  G --> R{误开需要纠正?}
  R -- 输入“关联回去”或点“并回原会话” --> S[把文字问答并入原会话<br/>归档误建会话并返回]
  R -- 点按钮旁 ▾ --> T[选择任意已有会话作为目标]
  F --> H[状态条提示 · 不切换视图]
  G --> H
```

1. 客户端拦截 DSH `conversation.sendSession`，这是 UI 实际提交消息的入口。
2. 发送前从客户端会话列表快照读取候选标题，收集当前会话最近对话作为上下文，调用插件的 `/topic-router/classify`。
3. 宿主侧通过 DSH 辅助模型槽位解析模型，生成一个 JSON 决策：
   ```json
   {"target":"existing","sessionId":"...","title":"","reason":"...","confidence":0.93}
   ```
4. 客户端校验目标；`existing`/`new` 使用保留的后台会话发送，不触碰 UI 导航；`current` 按原始发送逻辑处理。
5. 成功后记录路由日志并更新状态条。
6. 新建后台会话时在客户端本地记录“原会话 → 新会话”的来源。用户说“关联回去 / 并回原会话”时，不再调用分类模型：客户端调用 `/topic-router/merge`，宿主把新会话中真正可见的问答追加到目标会话（隐藏的运行时上下文、技能指令、时间提醒和插件快照不会搬移），归档误建会话，刷新列表并切回目标会话。“选择会话 ▾”则列出所有已有会话供另选目标。

## 安装到 DSH

本仓库是 bundle 形式的 DSH 插件。需要：

- 可运行的 DeepSeek Harness，版本支持以下 peer 依赖：`@deepseek-ai/dsh-auxiliary-model >= 0.2.0-rc.1`、`@deepseek-ai/dsh-llm >= 0.2.0-rc.1`。
- 一个可用的辅助模型（或主模型可回退）。

将本仓库作为依赖链接/安装到你的 DSH profile（例如本地开发时使用 `link:` 路径），并在 profile 的 `package.json` 中把它加入 `dsh.profile.bundles`：

```json
{
  "dependencies": {
    "dsh-topic-router": "link:/absolute/path/to/dsh-topic-router"
  },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-topic-router"]
    }
  }
}
```

重新加载/重启 DSH 后，在“插件”页确认 `dsh-topic-router` 已启用。输入框下方出现 **“话题路由已启用”** 即表示插件正在工作。

> 安装路径、profile 名称和 bundle 结构以你的 DSH 版本为准；宿主模块由 DSH 运行时提供，本仓库不包含 `node_modules`。

## 配置

- 打开 **DSH 设置 → 话题路由**（辅助模型槽位 `topic-router`），可选择分类使用的辅助模型与推理强度。
- 默认模型策略为 `auxiliary`，默认推理强度为 `lowest`；若辅助模型不可用，会回退到当前主模型。
- 插件不包含用户级 token 或 API Key，所有模型调用均走 DSH 已配置的模型连接。

## 使用说明

详细行为见 [docs/DETAIL.md](docs/DETAIL.md)，要点：

- 新会话的第一条消息不分类，从第二条消息开始自动判断。
- “继续”“好的”这类承接短句，以及“新建一个会话”这类明确指令，按字面留在当前会话，不调用分类模型。
- 分类失败或超时（约 12 秒）时，消息在当前会话照常发送；后台投递失败也回退到当前会话。
- 需要查看后台结果时点击状态条旁边的“查看”；插件本身不会自动跳转。
- 插件新建后台会话后，输入框下方会出现 **「并回原会话」** 和 **「选择会话 ▾」**。点击“并回原会话”（或在误建会话里直接发送“关联回去”“并回原会话”），这次问答会搬回原会话，误建会话归档隐藏，并回到原会话。点击 **「选择会话 ▾」** 可从下拉列表选择其他正常已有会话作为目标（不含已归档会话和侧边/子会话）；没有记录到原会话时，也可用它手动选择。
- 自动并回只搬移用户和助手可见的文字问答，不搬移工具调用/结果、推理过程和附件；只影响当前问答，不会改动自动化任务或定时任务。
- 路由日志在系统临时目录：Windows 为 `%TEMP%\dsh-topic-router.log`，类 Unix 为 `$TMPDIR/dsh-topic-router.log`。日志包含决策输入和原因，**可能包含消息内容**，请按需清理。
- 在插件页停用 `dsh-topic-router` 即可关闭；停用时会释放后台会话引用。

## 隐私说明

为实现分类，插件会把以下内容发送给你在 DSH 中配置的模型提供方：

- 即将发送的新消息文本（最多 4000 字符）；
- 当前会话最近最多 6 条消息的截断文本（总计约 1800 字符）；
- 当前会话标题/ID，以及候选会话的标题、ID 和工作区路径（各截断到 120 字符）。

插件不发送附件二进制内容、不采集遥测，也不会把数据发送到 DSH 配置之外的端点。分类成功后的决策会写入本地临时日志，日志不自动上传。并回操作只在本机 DSH 的会话存储之间搬移文字，不调用模型；原会话来源记录保存在浏览器本地存储中，30 天后过期。

## 本地测试

需要 Node.js（使用内置 `fetch`、`node:assert` 等，无需安装依赖）：

```bash
npm test
# 或
node test/client.test.cjs
node test/merge-core.test.cjs
node --import ./test/register-merge-loader.mjs test/merge-host.test.cjs
```

当前测试覆盖（客户端 19 组）：留在当前、转到已有会话、新建后台会话、状态条、短句/指令跳过、空白消息跳过、输入法组合态、分类失败回退、后台投递失败回退、旧版包装器清理、仅保留目标会话引用并在停用时释放、候选快照优先且不调用列表 RPC、关联回去指令识别、并回原会话与下拉选目标、并回失败保留重试入口等。合并核心（6 组）覆盖指令识别、可见文字问答提取、跳过关联命令本身、仅用户消息、turn 延续和模型来源归因。宿主合并（7 组）覆盖真实事件写入与 turn 延续、无 Agent 阶段字段时的安全降级、非法/缺失/子代理会话拦截、空会话与超限内容、写入失败不归档、归档失败仍报告已搬移内容。

## 项目结构

```text
dsh-topic-router/
├── lib/
│   ├── index.js        # 宿主插件：/topic-router/classify、/topic-router/merge、/topic-router/log、辅助模型绑定
│   ├── client.js       # 客户端插件：预判、发送拦截、后台投递、并回与目标选择、状态条
│   └── merge-core.js   # 合并核心：指令识别、可见文字问答提取
├── locale/             # 中英文插件元数据
├── docs/DETAIL.md      # 用户向功能说明
├── test/client.test.cjs
├── test/merge-core.test.cjs
├── test/merge-host.test.cjs
├── test/stubs/         # 离线测试用的 DSH 运行时桩
├── test/register-merge-loader.mjs
├── cordis.patch.yml    # DSH bundle 插入声明
├── icon.svg
├── package.json
└── LICENSE
```

## 兼容性与限制

- 依赖 DSH 内部客户端服务契约（`conversation.sendSession`、`sessions` 快照、`slots`、`remote.session`）与宿主 API（`webServer`、`llm`、`auxiliary-model`、`sessionController.resolveAgent`、`workspaceRegistry.archiveSession`，以及 Agent 的 `runMaintenance` 阶段计数）。DSH 升级后内部接口可能变化，请以实际版本为准。
- 分类依赖模型判断，可能出现误分类；可在设置中更换更合适的辅助模型，或停用插件。
- 仅处理纯文本消息；携带附件、以 `/` 开头的指令、空白会话首条消息会走原始发送流程。
- 自动并回仅搬移用户和助手可见的文字，不迁移工具调用/结果、推理过程、附件或运行中任务；被并回的误建会话会归档隐藏（可在归档中恢复），不是永久删除。目标或误建会话正在生成回复时，需等生成结束后再并回。

## 许可证

[MIT](LICENSE) © 2026 dsh-topic-router contributors
