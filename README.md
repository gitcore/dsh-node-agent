# dsh-node-agent

## DSH 0.3.0-rc.4 compatibility

当前源码面向公开 SDK `0.3.0-rc.4`，peerDependencies（包括 `@deepseek-ai/dsh-host-webserver`）均与该版本对齐。Host 半场现在要求 DSH 的 `webServer` 服务；Web 启动凭据通过触发 `webserver/entry-url` 事件、从同步收集到的入口 URL 中读取。DSH 0.3 已移除旧的 `connection.authenticatedUrl`，插件不能再依赖它。树莓派生产部署已于 2026-12-18 升级到此版本；Sunset 中的 `.dsh/clusterlink-v3-local` 是独立的 `0.2.2-rc.1` 参考部署副本，不随本次更新。

## ClusterLink v4 capability and endpoint routing

注册使用 `protocolVersion: 4`、固定路由身份 `endpointType: "dsh"`、显示类型 `nodeType: "dsh"`，并保留 `link.version`。Hub 派发的外层信封使用完整 `target` EndpointRoute 跳数组（不是 `toNodeId`）；节点在接受任务前校验目标首跳为 `dsh:{nodeId}`。

所有 `reportPayload` 上行消息使用独立的 `ClusterLinkPayloadReport`：`correlationId` 引用原派发外层 `id`，`origin` 保存原派发完整目标路由，不含投递地址字段。任务终态和重复派发重放都复用原派发 `origin`；日志不记录节点 Key。能力报告仍按 `reportCapabilities → acceptedRevision → readyNode({capabilityRevision})` 握手，订阅 `dsh.a2a` v1 与 `dsh.web-authorization` v1。

## Blocking user questions (0.1.7-rc.1)

The capability catalog explicitly advertises `agent.questions/v1`, with
`resumeAfterRestart=false`. The production adapter installs an agent-scoped
`user-questions/request` awaited listener and returns answers to the original tool
Promise. It validates the exact live root/task and observes AbortSignal. A private
handle is created once per Promise and is never exposed in A2A or ChatPush.
Responses bypass the original task/context queue; unrelated contexts continue.
The fixed SDK question tool has no automatic answer deadline; AbortSignal and
plugin disposal remain authoritative. This plugin has no separate execution-time
budget to reset. Native progress must confirm an
answer before Running is reported. No followup or rerun substitutes for an answer.

The private `<contextBindingsFile>.interactions.json` schema3 journal records outer
dispatch signatures, task event sequence, ordered question snapshots and accepted
responses. Each historical answer is deeply validated against its own retained
question, including complete question coverage, option membership and selection
limits; question/response identities are task scoped. All entries, histories and
last events must validate before any interrupted work is recorded as failed.
Earlier undeployed schema2 journals lack provable question history and are rejected
without mutation; startup never fills or migrates missing history. Original dispatches and accepted answers never reexecute after restart.
Unknown or damaged journals fail without overwriting source evidence. User-facing
question payloads and all event ordering follow the Sunset delegation interaction
contract under `docs/projects/delegation/delegation-user-questions.md`.

## DSH 0.1.7-rc.1 execution preset requirement

Each execution session resolves the host's configured default Agent preset, records its ID in session metadata, and awaits `agentPresets.mount()` in the factory setup before any prompt. The preset supplies tools and prompt sections; constructing an Agent with only a model does not install tools. Missing or broken preset/model services fail explicitly. Model selection is read when the execution session is created, after host settings have loaded.

Regression tests cover preset setup ordering, failed/missing presets, and current model selection. A real `opencode-go/deepseek-flash` test through TaskIntake observed 27 tools, a bash tool/call and tool/result, and the expected final reply. Plain-text DSML is never interpreted as executable commands.

dsh 集群节点插件：将 `dsh web` Host 接入 sunset `ClusterLinkHub`（SignalR），接收任务 → 创建或精确恢复 dsh agent 会话执行 → 事件/结果经 `reportPayload` 回流。附带 web-ui 侧栏"集群"面板。

- 需求文档：`requirements-v3.md`
- 协议契约：ClusterLink v4（camelCase，方法名大小写敏感，见 Sunset 文档 `docs/projects/cluster-link/dsh-cluster-link-api.md`）
- Spike 验证记录：`spike/signalr-report.md`（真实 hub 实测通过）

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `SUNSET_HUB_URL` | `http://localhost:5080/cluster-link/hub` | ClusterLinkHub 地址；私密授权上报需显式配置 IP HTTP(S) 或域名 HTTPS |
| `SUNSET_NODE_TOKEN` | -（必填） | 节点 Key（Bearer token）；**禁止日志化** |
| `SUNSET_NODE_ID` | -（必填） | 管理端预配置的正整数节点 ID（字符串） |
| `SUNSET_CONTEXT_BINDINGS_FILE` | 配置文件同目录，或 `$DSH_HOME/dsh-node-agent-contexts.json` | 私有原生会话绑定文件，必须位于持久卷；显式路径优先 |
| `SUNSET_PROFILE_SCOPE` | SDK `profileContext.dir` | 非 DSH launcher 环境须显式提供稳定 profile 标识；不使用 cwd |
| `SUNSET_MAX_CONCURRENCY` | `4` | 最大并发任务数 |
| `SUNSET_HEARTBEAT_INTERVAL_MS` | `30000` | 心跳间隔 |
| `SUNSET_EVENT_BATCH_MS` | `100` | 事件聚合窗口（也是断线缓冲重试间隔） |
| `SUNSET_EVENT_BUFFER_SIZE` | `1000` | 事件缓冲上限（断线时，超出丢最旧） |
| `SUNSET_LOG_BUFFER_SIZE` | `500` | UI 日志缓冲条数 |
| `SUNSET_WORKSPACE` | `process.cwd()` | 必须唯一解析到允许的真实已注册工作区的明确默认 |
| `SUNSET_DSH_VERSION` | 实际已安装公开SDK版本 | 注册上报的 link.version，仅显示 |

## 连接与自动重连

插件启用后无需手动重连。首次连接失败按 `ReconnectPolicy` 的 [0, 1, 5, 15, 30] 秒基数加抖动退避（封顶 30 秒）持续重试；已建立连接断开时先由 SignalR `withAutomaticReconnect` 按同一序列重试，序列耗尽后自动建立新连接继续重试。重试期间状态保持 `reconnecting`，成功后重新注册、刷新能力目录和 Web 授权并恢复心跳。插件卸载会停止重试，缺少必需节点配置时明确保持离线；集群面板的“连接服务器”仍可立即触发一次重试。

## 构建

### DSH Web 按钮授权（0.3.0-rc.4）

插件依赖 Host 的 `webServer` 服务。在注册和重连成功后，触发 `webserver/entry-url` 事件并从同步收集到的入口 URL 中读取当前进程的 token，再通过同一 SignalR Hub 的专用 `reportWebAuthorization(token)` 方法私下上报；不会使用会广播的 `reportPayload`。DSH 0.3 起 `connection.authenticatedUrl()` 已被移除，不能再用旧方式读取凭据。失败仅记录通用错误，显式刷新或已知配置事件后重新上报；心跳不探测能力/授权，不把 token 放入日志或 UI。

Web App 需同时更新。系统管理员在节点详情的「DSH 授权」区块保存 HTTPS 根地址（本机浏览器也可填 `http://localhost:3080/`、127.0.0.1 或 [::1]），点击按钮访问网站 `/dsh/{nodeId}/authorize`，网站校验权限后返回 302。插件的 `SUNSET_HUB_URL`（或配置文件 `hubUrl`）仅支持 HTTP/HTTPS：IPv4/IPv6 字面 IP 地址允许 HTTP，例如 `http://172.22.0.1:5080/cluster-link/hub`、`http://[::1]:5080/cluster-link/hub`；域名必须使用 HTTPS，包括 localhost 和 host.docker.internal。这是 Hub 私密上报的规则，不改变网站保存 DSH 浏览器访问地址的规则。不要把 Web token 当作 `SUNSET_NODE_TOKEN`，两者用途不同。

### 编译

```bash
npm install --legacy-peer-deps   # 仅 @microsoft/signalr 等自有依赖（peers 由 Host 提供）
npm run build                    # tsc 编译 Host + esbuild 构建 client bundle
```

## 部署（依赖身份关键）

插件运行时 import 的 `@deepseek-ai/*`（cordis、dsh-session、dsh-typert-protocol…）**必须与 Host 是同一物理模块**（`@Remote` 装饰器的标记表是模块私有 WeakMap，重复实例会导致 Remote 方法发现失败且无报错）。两个必要条件：

1. **dsh 版本锁定**：开发/部署用同一版本（`npm i -g @deepseek-ai/dsh@<同版本>`）
2. **解析锚点**（cordis.yml 用 bare 名 `dsh-node-agent`，需要两处可解析）：
   ```bash
   ln -s /opt/dsh-node-agent /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/dsh-node-agent   # Host loader
   ln -s /opt/dsh-node-agent <DSH_HOME>/profiles/web/node_modules/dsh-node-agent                       # client-modules
   ```
   ⚠️ 插件自身 `node_modules` 里**不要**放指向宿主树的 `@deepseek-ai` 符号链接——npm install 会跟随它并修剪宿主树（本项目的 `scripts/sync-to-tree.sh` 已按此规避）。插件放进宿主树后，其 `@deepseek-ai/*` 天然从父级 `node_modules` 解析到宿主副本。

启动：`dsh web --patch /opt/dsh-node-agent/cordis.yml`（**不要加 `--no-open`**，它会导致 commander 参数解析失败），`SUNSET_*` 经环境注入。Hub 域名必须使用 HTTPS，IP 地址允许 HTTP/HTTPS。

## 生产加载步骤（Step by step）

> 注意：`--no-open` 是未知选项，会破坏 `dsh web` 的参数解析（报 `unknown option '--patch'`），不要使用。容器无显示环境下浏览器打开失败是静默的，无影响。

1. **获取插件**：`git clone https://github.com/gitcore/dsh-node-agent /opt/dsh-node-agent`
2. **dsh 版本锁定**：`npm i -g @deepseek-ai/dsh@0.3.0-rc.4`（与公开 SDK 版本一致）
3. **构建**：
   ```bash
   cd /opt/dsh-node-agent
   npm install --legacy-peer-deps --omit=dev   # 仅 @microsoft/signalr 等自有依赖（--legacy-peer-deps 防 npm 自动装 peer 并踩符号链接）
   node build-client.mjs                        # 预构建 client bundle
   ```
4. **依赖身份**（关键，见上）：把插件放进宿主树或符号链接两处锚点：
   ```bash
   ln -sfn /opt/dsh-node-agent /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/dsh-node-agent      # Host loader（也解决 @deepseek-ai 身份）
   mkdir -p <DSH_HOME>/profiles/web/node_modules
   ln -sfn /opt/dsh-node-agent <DSH_HOME>/profiles/web/node_modules/dsh-node-agent                            # client-modules（UI 半场）
   ```
   `<DSH_HOME>` 默认 `/data/dsh-home`；若是挂载卷，把第二条链接放进容器 entrypoint。
5. **环境变量**：`SUNSET_HUB_URL`（域名须 HTTPS，IP 允许 HTTP/HTTPS）、`SUNSET_NODE_ID`（管理端正整数）、`SUNSET_NODE_TOKEN`（节点 Key）、可选 `SUNSET_MAX_CONCURRENCY` 等。默认 Hub 仍为 `http://localhost:5080/cluster-link/hub`，为保留持久会话的原 Hub 作用域不自动改写；该默认值不满足新授权上报规则，需显式配置符合规则的地址。已有持久会话的 Hub 地址属于绑定身份，变更须按原有迁移要求处理。
6. **启动**：`dsh web --patch /opt/dsh-node-agent/cordis.yml`（首次验证用 `--dump-config` 确认条目已合成）。
7. **持久加载**（重启容器也生效）：把 `cordis.yml` 的内容（`- insert: [...]`）合并进 `$DSH_HOME/cordis.patch.yml`，再重启 dsh web。注意 `name: dsh-node-agent` 的解析锚点（第 4 步）必须同时就位。

Docker 一键方案见仓库根 `Dockerfile`。

## 共享 A2A wire 与同步升级

DSH（`dsh`）和 ChatGPT（`chatgpt`）共享官方 A2A JSON 与包装契约，但业务类型按节点命名：DSH 使用 `dsh.a2a.message/task/task-status-update/task-artifact-update`，ChatGPT 使用 `chatgpt.a2a.*`。此插件只实现 DSH 节点；服务器、DSH 插件和 ChatGPT 节点须同步升级。旧 bare `a2a.*` 和 `chatgpt.prompt.*` 不作为 alias 接收。SignalR 注册、心跳和 `payloadDispatched` / `reportPayload` 方法不变，DSH preset/provider/runtime 仍留在 DSH。现有服务器内部 `dsh-delegation-*` correlation 和委托数据库目录是持久关联，不是旧 wire 的兼容层。

## 指定工作区（共享 A2A）

任务可以指定会话归属的工作区（否则出现在侧栏"未分组"）。会话 cwd 用工作区路径并 attach 到工作区账目，侧栏即按工作区分组显示。

- **`payloadDispatched` / `dsh.a2a.message`**：`payload.a2a` 是官方 A2A v1 `Message`，用官方 SDK `@a2a-js/sdk` 解析；工作区提示放在节点配置块的 `payload.dsh.workspace`，prompt 取全部 text parts 拼接：
  ```json
  { "id": "delivery-01", "target": [{ "type": "dsh", "key": "1" }], "payloadType": "dsh.a2a.message",
    "payload": { "dsh": { "workspace": "/path/to/dir" },
      "a2a": { "role": "ROLE_USER", "parts": [{ "text": "..." }],
               "messageId": "msg-01", "contextId": "ctx-01" } } }
  ```
  外层 `id` 只用于回包 correlation，不能代替 A2A taskId/contextId。当前插件不再订阅旧 `a2aMessageReceived` / `taskDispatched`；回包使用 `reportPayload`。

新配置只能选择已上报真实工作区 ID。已有持久绑定的旧 **id/标题/绝对路径** 保留原串，但只有真实、唯一且位于 allowed roots 的解析才可执行。missing、同名歧义、out-of-root 明确失败；不会创建陌生目录或静默切默认工作区。路径不进入公开 catalog。

按 ClusterLink 契约（§8），可用 `SUNSET_WORKSPACE_ROOTS`（`:` 分隔）或配置文件 `workspaceRoots` 限制路径提示只允许落在指定根目录内；未配置时不限制。

## 会话上下文与续聊（A2A v1 §3.4 + server-owned context 策略）

- **`contextId` 标识对话，`taskId` 只标识对话内的一个任务记录**；context registry 管理 A2A identity、队列及执行绑定。DSH runtime handle 是进程本地资源，不持久化或放入 A2A payload。
- **首条消息**（无 `contextId`/`taskId`）：节点生成两者并回传；私有映射保存 contextId → 精确 DSH native sessionId、工作区、execution、实际 preset/model 与 hub/node/profile scope。正文仍由 SDK 原生 session persistence 保存。
- **同一对话开新任务**：已知 `contextId`、无 `taskId` → 新建节点生成的 taskId，保留该 context 的工作区和 execution 绑定。
- **继续既有任务**：带已知 `taskId`（`contextId` 可选）→ 继续该 task 所属 context 的 DSH 会话；终态任务的引用会开启同对话的新任务（旧任务记录不可变）。
- **强制拒绝（零执行副作用）**：未知 `taskId`（task not found）、`taskId` 与 `contextId` 不匹配、同 context 换 workspace 或 execution。只有 contextId 而无 taskId 的可信后续请求可重建本地 context 记录，随后依据私有原生会话绑定恢复。
- **串行与提问**：同一 context 的 prompt 执行严格串行（submitted FIFO → working → 终态）。支持 `agent.questions/v1` 的原生工具提问可挂起为 `input-required`，答案携带原 taskId/contextId 和 interactionId/responseId，绕过 prompt 队列返回原工具 Promise；其他 context 可继续执行。没有原生提问句柄的普通 payload `input-required` 仍返回终态 `failed` 并释放队列。插件重启后未完成任务明确失败，不重建工具 Promise。
- 所有状态转换通过 `reportPayload(payloadType=dsh.a2a.task-status-update)` 携带官方 A2A `TaskStatusUpdateEvent`（官方 SDK 序列化），并回传 `taskId` + `contextId`，省略 reserved `sessionId`。
- 同进程、重启后和 idle handle 淘汰后优先按私有绑定调用 SDK `agents.resume({ resumeSessionId })`，保留同一个原生会话与历史。缓存句柄使用前只检查持久元数据；被删除或无法识别时释放后让 SDK exact resume 分类。只有 SDK 明确返回该 ID 的 `SessionPersistenceNotFoundError` 才创建替代原生会话，并更新对应 native ID；A2A contextId、聊天会话 ID 和 wire 不变。busy、损坏、权限或其他加载异常明确失败，不开新会话。
- 新 context 及安装前没有私有映射的旧 context 首次初始化新原生会话；不按标题、时间或正文猜测历史会话，不能自动恢复或合并安装前的历史。已失败任务不会自动重试。
- 事务先保存 pending 精确 ID，创建/恢复后必须 `sessions.flush()` 返回 true，工作区绑定成功，再原子提交 ready native ID，之后才输入 prompt。替代时保留旧 ready ID；中断恢复继续同一个 pending ID。flush/写入失败不执行输入；映射写入失败后该 store 停止工作，重新加载磁盘状态前不会再随机创建。映射文件不得由多个插件实例同时写入。
- `payload.sessionId` 仍然 reserved，不参与执行、context 选择、恢复或去重签名；原生 ID 只在节点私有映射中存在，不回传到 payload。原生历史恢复与下文的持久 dispatch 账本分别负责会话历史和请求去重。

### Outer dispatch 幂等边界

- 节点在创建 task/context/runtime 之前，以 outer envelope `id` 保存持久 journal 预留并 claim 进程内有界账本项；请求签名覆盖完整 `target` 路由、outer `correlationId`、`payloadType` 和 `payload.dsh/a2a`，不包含 reserved sessionId 或可变化的 envelope 时间戳。
- 同一 `id` 的完全相同请求在原任务 active 时被忽略，不会重复创建 task/context/session 或再次调用 agent；原任务继续用该 `id` 回报。
- 原任务 terminal 后，完全相同的请求重放账本保存的同一个完整终态 envelope，因此 taskId/contextId、正文或失败、messageId、return envelope id 与时间戳都不变。
- 在 runtime 尚未建立时（例如达到并发上限或新建 handle 失败），节点通过官方 SDK 生成 terminal `failed`：保留 outer correlation，携带非空 opaque A2A taskId/contextId/messageId，并省略 reserved sessionId；已有请求/已生成 contextId 时复用，否则随机生成，绝不从 outer correlation 或 DSH session 派生。发送前同样先写入幂等账本。
- 同一 `id` 携带不同 a2a/context/dsh.workspace/dsh.execution 属于协议冲突：节点明确记录错误并拒绝执行，同时保留原任务的权威结果。reserved sessionId 的改动不改变签名。不能用同一 correlation 上报第二个终态，否则服务端无法区分冲突结果与原任务结果。
- 进程内账本默认保留最近 1000 项；私有 schema3 journal 另行保存 dispatch 签名、任务身份、最后事件和历史答案。保留 journal 时，重启后的相同 dispatch 重放已保存结果，不重新执行；未完成任务转为稳定的失败结果。持久化失败明确报错。该保证依赖 journal 的完整保留，不等同于模型或外部工具副作用的事务 exactly-once。

## 卸载清理

插件卸载（fiber dispose）时：停止 SignalR 连接、取消并 dispose 所有进行中的 agent、清空事件/日志缓冲。

## 工程结构

```
src/
├── index.ts                 Host 入口（装配 + 清理 + 错误隔离）
├── client.tsx               Client 入口（sidebar.footer.action + strict-codec remote mount）
├── cluster-view.tsx         集群面板组件（轮询）
├── protocol.ts              真实契约类型 + 配置 + 事件白名单
├── connection/              hub-connection（连接/注册/心跳/上报/A2A）+ reconnect-policy
├── task/                    task-intake（DSH 命名空间 A2A 接入）+ task-registry + task-completion
├── events/                  event-relay（订阅/白名单/脱敏）+ event-buffer（聚合/断线缓冲）
└── services/                cluster-service（TypertRemoteService）+ log-buffer
```

## Delegation execution selection

`dsh.a2a.message` requires a sibling `payload.dsh` object with `workspace` and `execution`; official A2A JSON stays at `payload.a2a`. The DSH block cannot be omitted; `{}` uses an existing binding or an explicit, resolvable node default. Missing defaults fail loudly. A present block must be an object and cannot contain unknown fields. Bare `a2a.*`, ChatGPT wire prefixes/blocks, dual node blocks, and top-level `workspace` or `execution` (including mixed old/new wrappers) are rejected before dispatch claiming, deduplication, or task/context creation. `sessionId` stays reserved at the wrapper root and never selects recovery state.
When omitted, new agents resolve the node's default preset and model selection. Existing contexts retain their original agent.
When supplied, `agentPreset`, `provider`, and `model` are required; `reasoningEffort` is optional and uses the selected model's default when omitted.
The node validates the exact model selection through `llm.resolveCallConfig` and mounts the named preset before prompting. Invalid or unsupported selections fail; no substitution occurs.
Execution configuration participates in dispatch deduplication and is immutable within an A2A context. Changing it requires a new context. Upgrade server and node plugin together; old nodes do not understand this field.

## ClusterLink v3 capabilities

Register includes `protocolVersion:3`; NodeType is display metadata. Actual
`dsh.a2a` and `dsh.web-authorization` modules report schemaVersion1 catalogs.
Handlers and the return gate are installed before a JSON-object report and
matching `readyNode({capabilityRevision})`. Each connection starts revision1;
new snapshots require a matching ready. Lost ack preserves the exact pending
report, recovered by the next explicit/event-triggered refresh; no timer retry.

The plugin declares workspaceRegistry as a required Cordis dependency. Cordis
waits for its asynchronous Service.init to activate before applying the plugin,
starting the Hub connection, or building the first catalog. A missing workspace
service prevents node startup and task intake. Cold-start readiness does not
depend on a timer or a later reconnect; context/native identity files are retained.

DSH directories use only public SDK workspaceRegistry.list/get,
agentPresets.list/resolve, llm.listProviders/listModels/resolveModelInfo and
agentDefaultModel.currentSelection. Preset diagnostics become short reason
codes. Unknown reasoning stays absent, efforts=[] means unsupported, defaults
are checked against the same provider/model snapshot. No remote model discovery.
The real SDK exposes settings/document-updated and llm/adapters-updated; these
coalesce dirty notifications. Workspace changes have no confirmed SDK event, so
startup/reconnect/manager refresh re-read them. Heartbeat never rebuilds catalogs.
Web tokens follow matching ready through private reportWebAuthorization only.

### Isolated reproducible verification

The integration bootstrap and `test:sdk` runner require this plugin at
`.dsh/dsh-node-agent` inside the Sunset checkout (with `Sunset.slnx`), an installed
`dsh-local` container and the stated local image. They are not standalone-clone
test commands. Unit tests and builds require the matching public SDK dependencies.

`tests/fixture/bootstrap-capabilities-stage.mjs --root
.tmp/cluster-link-capability-model/execution/plugin-stage` reads only installed
public package/type/lib files from `dsh-local` container, exports dependency+peer
closure and npm, verifies public SDK 0.1.7-rc.1/single physical instances and
per-file hashes. The target must be empty. No old stage, profile, authentication,
network installation or deployed plugin is an input. `--container` selects an
explicit installed source. Use validation instead of execution for independent
acceptance. Run build:host/test in that stage. `tests/cold-start.test.mjs` uses real Cordis
with a deferred Service.init and the actual plugin/report flow; it checks the
activation gate, missing-service behavior, first ready catalog and identity bytes. `npm run test:sdk -- --root
.tmp/cluster-link-capability-model/execution/fixture/real-sdk` launches an
isolated disposable local image with network disabled, readonly SDK stage and
a unique .tmp fixture root. It creates real SDK native history, restarts the
runtime, resumes the exact ID and checks busy/not-found boundaries without a
model call. It stops/removes its own container and writes a JSON report.

v3 hard cut requires the maintenance/data-upgrade/Host-first sequence in the
project capability contract. Keep original NodeId/Key/context/correlation/native
sidecar identities. This implementation work does not deploy or log in.
