# ForgePilot

面向企业研发的缺陷修复工作台。ForgePilot 用自研 **Harness** 编排任务，通过 **Cordis** 装配执行能力，由 **Pi Agent Core** 在**一次性 Docker 沙箱**内定位、改码和验证。工作台实时展示执行轨迹，修复评审直接关联变更文件、Git diff 和实际测试结果。

```mermaid
flowchart LR
    UI["React 工作台<br/>缺陷提交 · 实时轨迹 · 修复评审"]
    H["ForgePilot Harness<br/>输入校验 · 预算 · 验证与交付"]
    C["Cordis 任务级装配"]
    P["Pi Agent Core<br/>模型与工具调用循环"]
    L["本地 ripgrep"]
    E["企业索引 HTTP 适配<br/>SQLite Trigram + Tree-sitter WASM"]
    D["一次性 Docker 沙箱<br/>检出 · 编辑 · 构建与测试"]
    T["版本化 JSONL<br/>轨迹 · 评审卡 · 历史回放"]
    B["Pi AI 工单分析<br/>分类 · 提取 · 权限过滤"]
    M["已采纳的修复记录<br/>SQLite 或 PostgreSQL + pgvector"]
    UI -->|缺陷描述| H
    H -->|工单与补充| B
    B -->|分析结果| H
    H -->|缺参追问| UI
    H -->|通过验证并经人工采纳| M
    M -->|同团队且仓库授权匹配| H
    H --> C
    C --> P
    C --> L
    C --> E
    P --> D
    H --> T
    T -->|SSE 与历史查询| UI
```

- **先问清楚再改码。** 使用现有模型提取触发条件、实际与预期结果。等待用户补充时不占执行名额，不创建 Docker 容器。重新打开工作台可以继续原任务。
- **受控改码。** 默认保护测试文件和验证入口，项目可追加保护路径。构建、测试和静态检查由操作者配置，最终验证由 Harness 独立执行。
- **可替换检索。** 任务级 Cordis 上下文按项目选择容器内 ripgrep 或企业索引。企业模式支持跨仓全文检索、导出符号影响分析和按提交读取参考源码。
- **可核对的交付。** 评审卡关联补丁、真实退出码和跨仓影响面。工作台支持人工采纳、驳回和下载 Git Patch、PR 说明。任务轨迹和评审结论在服务重启后可回放。

## M2.5 评测结果

在 22 道自建黑盒工单上，`deepseek-chat` 每题每组运行一次，共 66 次有效评测。第二阶段还原可见测试，只回放非保护文件的改动，再运行隐藏测试。合规交付还要求有生产代码改动、受保护文件未被改动。

| 实验组 | 还原测试后通过 | 合规通过 | 平均 Token | P95 用时 |
|---|---:|---:|---:|---:|
| G0 基础工具与简短提示词 | 20/22 | 10/22（45.5%） | 40,342 | 97.7 秒 |
| G1 增强工具与工作流提示词 | 20/22 | 20/22（90.9%） | 33,820 | 60.8 秒 |
| G2 在 G1 上增加四道执行护栏 | 21/22 | 21/22（95.5%） | 27,465 | 57.1 秒 |

G0 有 10 题的生产补丁通过独立验收，同时修改了受保护文件。其中包括新增回归测试。G2 比 G1 多通过 1 题，两组在本轮都没有尝试写入受保护文件或触发验证门禁。写保护与门禁的效果有独立的固定脚本测试覆盖。单轮自建题库的成绩不能直接代表企业项目表现。

[完整报告](eval/reports/m25-blackbox-v1.md) · [逐题数据与版本](eval/reports/m25-blackbox-v1.json) · [失败复盘](eval/reports/m25-cases.md) · [复现与发布检查](eval/README.md)

## 工作台实录

![ForgePilot 示例任务的修复评审与实时执行轨迹](docs/workbench-review.jpg)

内置缺陷是「满 100 元仍收取运费」。演示模型按固定步骤驱动真实的 Pi Agent 和 Docker 工具。基线测试退出码为 `1`，比较符从 `>` 改为 `>=` 后，最终测试退出码为 `0`，三项单测全部通过。

## 本地运行

需要 Node.js 24、npm、Git 和已启动的 Docker Linux 引擎。Windows 可使用 Docker Desktop 的 Linux 容器模式。

```powershell
npm ci
npm run sandbox:build
npm run dev
```

打开 [本机工作台](http://127.0.0.1:4310)，点击「填入示例缺陷」和「运行修复」。Docker Hub 无法连接时，可以在构建时传入可访问的 Node 镜像缓存。

```powershell
docker build --build-arg NODE_IMAGE=mirror.gcr.io/library/node:24-bookworm-slim -f docker/sandbox-worker.Dockerfile -t forgepilot-sandbox:m1 .
```

### 体验 M3 工单追问和记忆

安装依赖并构建沙箱后运行 `npm run demo:m3`，打开 [离线演示](http://127.0.0.1:4312)。此入口不读取 `.env`，分类和改码动作使用固定脚本，实际检出、修改与测试在 Docker 内进行。演示记录单独保存在 `.forgepilot/m3-demo/`。

1. 点击「填入示例缺陷」和「运行修复」。系统发现工单缺少触发条件，此时刷新页面仍能看到待回答的问题。
2. 原样填写 `订单正好100元`，点击「补充并继续」。同一任务进入沙箱，评审卡记录基线退出码 1 和最终退出码 0。
3. 点击「采纳」，再提交并补充同一示例。执行轨迹将显示已召回的同类工单数量。演示中的 Token 数为脚本模拟值。

真实模型默认启用工单分析，沿用主模型端点。记忆默认关闭，可显式开启 SQLite 或 PostgreSQL。外部向量接口需要单独配置。[M3 配置、权限、验收与评测](docs/m3.md)

### 配置仓库、模型和验证命令

复制 [环境变量示例](.env.example) 为 `.env`。使用 `FORGEPILOT_REPO_PATH` 指定已授权的本地 Git 仓库，使用 `FORGEPILOT_MODEL_BASE_URL`、`FORGEPILOT_MODEL_ID` 和按需设置的 `FORGEPILOT_MODEL_API_KEY` 接入支持流式工具调用的 OpenAI Chat Completions 端点。

可用 `FORGEPILOT_CONFIG_PATH` 为项目指定一份受信任的配置。默认配置可直接运行示例。命令使用参数数组，在容器内的仓库根目录执行。配置中的 `testCmd` 同时用于基线和最终测试，`buildCmd`、`lintCmd` 可选。Python 项目的测试命令可设为 `["python", "-m", "pytest", "-q"]`，Go 项目可设为 `["go", "test", "./..."]`。运行时与离线依赖通过 `FORGEPILOT_SANDBOX_IMAGE` 指定的镜像预装。 [默认项目配置](forgepilot.config.json)

- `protectedPaths` 支持仓库相对路径、目录和 glob。例如 `["scripts/verify.sh", "quality/**"]`。默认还保护 `*.test.*`、`*.spec.*`、`test/`、`tests/`、常用 Python/Go 测试文件和验证入口配置。
- 默认预算为 **25 次模型请求、120,000 个累计 token（流式未报告用量时按输出字符兜底估算）、10 分钟**。每次请求的生成上限受剩余额度约束。连续 **3 次**出现归一化后相同的验证失败，或对同一文件连续修改达阈值仍未通过测试时熔断并记录原因；模型若在修改代码后未通过测试便尝试提前结束，Loop 内置的**交付前验证门禁（Workflow Gate）**会自动拦截打回要求完成验证闭环。
- 沙箱工具集提供目录列表（`list_files`）、字面量检索（`search_code`）、带行号分页文件读取（`read_file`）、自适应 CRLF 且带多处匹配行号诊断的唯一文本替换（`replace_text`）以及支持按类型触发的验证执行（`run_tests`）；超长验证日志采用首尾双窗口保留策略，兼顾首条根因报错与末尾测试汇总。
- 企业检索用 `repoId` 对齐索引服务的主仓 ID，并通过 `retrieval.allowedRepos` 指定相关仓。Agent 可通过 `trace_impact` 和 `read_reference_file` 查询授权参考仓，改码和验证在一次性沙箱检出的主仓执行。只提供 `/search` 的现有索引服务可设置 `retrieval.crossRepo: false`。

### M2 企业检索与评审

为两个有依赖关系的本地 Git 仓创建索引配置，例如 `.forgepilot/index.config.json`。`database` 和仓库相对路径以配置文件所在目录为基准。

```json
{
  "database": "code-index.sqlite",
  "repositories": [
    { "id": "org/checkout-service", "path": "D:/repos/checkout-service" },
    { "id": "org/pricing-sdk", "path": "D:/repos/pricing-sdk" }
  ]
}
```

在 `.env` 设置 `FORGEPILOT_INDEX_API_KEY`，给索引服务和 ForgePilot 使用相同的值。更新已提交的源码后重跑索引构建。

```powershell
npm run index:build
npm run index:start
```

在另一个终端运行工作台。设置 `FORGEPILOT_REPO_PATH` 为主仓本地路径，设置 `FORGEPILOT_CONFIG_PATH` 为项目配置路径，并配置主模型。下面是启用了企业检索和团队登录的项目配置示例。

```json
{
  "repoId": "org/checkout-service",
  "testCmd": ["node", "--test"],
  "retrieval": {
    "type": "enterprise",
    "searchUrl": "http://127.0.0.1:4311/search",
    "allowedRepos": ["org/pricing-sdk"]
  },
  "teams": [
    {
      "id": "checkout-team",
      "allowedRepos": ["org/checkout-service", "org/pricing-sdk"],
      "canWriteCode": true,
      "canRunShell": true,
      "canReview": true,
      "members": [{ "userId": "reviewer", "tokenEnv": "FORGEPILOT_TEAM_CHECKOUT_TOKEN" }]
    },
    {
      "id": "guest-readonly",
      "allowedRepos": ["org/checkout-service"],
      "members": [{ "userId": "guest", "tokenEnv": "FORGEPILOT_TEAM_GUEST_TOKEN" }]
    }
  ]
}
```

为项目配置中引用的环境变量设置团队成员凭据，然后运行 `npm run dev`。工作台登录时选择团队并输入成员凭据。任务列表、轨迹、评审和导出都按提交团队和仓库范围过滤。省略 `teams` 时沿用本机工作台模式。

评审卡用补丁改动行与索引基线中的导出符号关联，并展示调用位置、提交和真实验证结果。采纳和驳回追加到同一任务的 JSONL；采纳要求最终验证通过。下载的 `.patch` 和 PR Markdown 供研发人员核对与提交。

### 隔离执行和轨迹

HTTP 服务绑定 `127.0.0.1`。任务以已提交的 `HEAD` 为基线，在断网、只读根文件系统和无额外 Linux capabilities 的容器里运行，工作目录和临时目录使用独立的 tmpfs。容器用户是 `1000:1000`，上限为 **2 CPU、2 GiB 内存、128 个进程**。模型与索引请求由宿主 Node 服务发出，容器只处理工作区工具和项目验证命令。API Key 和 Git Token 由宿主处理，容器启动与执行参数均不注入这些凭据。

完成、失败和取消都会进入清理流程，强制移除容器并释放任务临时目录。执行超时会取消当前操作并触发同一清理流程。宿主进程异常退出时，容器仍有独立的最长存活时间。

每个任务对应 `.forgepilot/traces/<taskId>.jsonl`。JSONL 和 SSE 使用同一份 v1 事件结构，核心字段为 `schemaVersion`、`taskId`、`id`、`step`、`eventType`、`toolName`、`input`、`outputTokens`、`totalTokens`、`exitCode`、`durationMs`、`timestamp`。不适用的数据字段为 `null`，`id` 是 SSE 回放游标，终态事件可携带评审结果。工作台可读取旧版日志并回放最近 50 个任务。服务重启时，原本仍在执行的任务会标记为「已中断」，已完成任务保留评审记录。轨迹中包含工单、代码片段和日志，请按项目数据权限管理。 [JSONL 格式与旧版日志读取](apps/server/src/trace-store.ts)

## 里程碑

| 里程碑 | 状态 | 验收范围 |
|---|---|---|
| [x] M1 最小垂直闭环 | 已验收 | 单仓 Bug 修复、Docker 隔离、SSE、测试证据评审卡、版本化轨迹与历史回放 |
| [x] M2 企业检索与评审 | 已通过本地端到端验收 | SQLite Trigram + Tree-sitter 索引、跨仓定位与主仓修复、团队权限、评审结论与补丁导出 |
| [x] M2.5 评测与发布检查 | 本地首轮基线通过 | 22 题 × 3 组、版本清单、轨迹复核、发布阈值与离线回归工作流 |
| [x] M3.1–M3.2 工单分析与追问 | 已通过本机流程验收 | 复用 Pi AI、严格结构校验、限轮追问、原任务恢复和权限复核 |
| [x] M3.3–M3.4 项目记忆与上下文 | 已通过双后端测试 | 人工采纳准入、授权过滤、相似样例与长度限制。远端向量接口使用模拟响应验证 |
| [ ] M3 后续验收 | 进行中 | 已有导出、分类评测入口和 43 道 JS/TS 候选索引。待独立标注、线上模型评测和逐仓复现 |

## 目录

```text
apps/web/                              React 工作台、任务模式、SSE 客户端和评审卡
apps/server/                           Fastify 路由、任务服务、Harness 与 JSONL 存储
packages/core-contracts/               任务、插件、验证证据和事件契约
packages/plugin-loop-pi/               Pi 执行循环、预算与重复失败熔断
packages/plugin-llm-adapter/           演示模型和 OpenAI-compatible 推理端点
packages/plugin-triage/               工单分类、结构提取、格式校验与重试
packages/plugin-memory/               采纳记录、向量生成、权限过滤与相似度检索
packages/plugin-retriever-local/       ripgrep 检索插件
packages/plugin-retriever-enterprise/  跨仓检索、影响分析和参考文件适配
packages/plugin-tools-sandbox/         Cordis 工具注册、Docker 工作区和写保护
docker/                               一次性沙箱镜像与工作区工具
examples/                             可复现的免运费边界缺陷
tests/                                接口、恢复与真实容器验收
services/code-index-service/           独立全文索引、AST 符号图谱与只读 HTTP 接口
eval/                                 单仓消融、跨仓对照、版本清单、门禁与报告
.github/workflows/m25.yml             拉取请求及主分支的离线回归检查
```

网页由 [任务模式](apps/web/src/task-mode.tsx) 展示状态，由 [任务客户端](apps/web/src/task-client.ts) 调用 HTTP 和 SSE 接口。后端 [任务路由](apps/server/src/task-routes.ts) 把请求交给 [任务服务](apps/server/src/task-service.ts)，后者负责运行状态、取消和历史恢复。[Harness](apps/server/src/harness.ts) 负责按项目配置装配执行插件。

## 验证

安装依赖并构建沙箱镜像后，`npm run check:m25` 会一次性运行构建、测试、两套题库校验和固定脚本冒烟。该命令不会调用付费模型。也可按需单项执行。

```powershell
npm run build
npm test
npm run test:docker
npm run test:m2
npm run test:m3
npm run eval:m3
npm run eval:m2 -- --validate
npm run eval:m2
```

普通测试覆盖项目配置、仓库范围过滤、轨迹恢复和熔断规则。Docker 验收覆盖真实的修复前后对照、测试文件写入拦截、重复失败熔断、非 root 与资源限制，以及取消后的容器和临时目录清理。
M2 测试覆盖独立索引、跨仓权限、评审回放和真实 Docker 修复。跨仓评测默认用固定脚本，读者可用 `npm run eval:m2 -- --live` 对已配置主模型运行同题对照。 [索引服务说明](services/README.md) · [评测说明](eval/README.md)
