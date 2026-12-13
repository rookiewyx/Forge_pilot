# ForgePilot M2.5 评测与发布检查

[首轮报告](reports/m25-blackbox-v1.md) · [66 条脱敏数据](reports/m25-blackbox-v1.json) · [三个失败案例](reports/m25-cases.md) · [题目来源](datasets/PROVENANCE.md)

单仓题库包含 18 道自建工程题和 4 道开源库行为改编题。每题用黑盒工单描述现象、复现条件和预期行为。评测器负责注入缺陷和隐藏测试。另有 4 道独立跨仓题。这里的双阶段验收借鉴 SWE-bench，所有成绩仅针对本地样例。

## 1. 先做工程回归，无需模型额度

使用 Node.js 24、Git、Docker。在仓库根目录安装依赖并构建镜像。修改 `docker/sandbox-worker.mjs` 后需要重新构建。

```powershell
npm ci
npm run sandbox:build
npm run check:m25
```

[回归工作流](../.github/workflows/m25.yml) 在拉取请求、主分支推送或手动触发时做同样的检查。依赖和镜像构建可能需要联网，测试不会访问外部模型接口。

| 单项命令 | 检查内容 |
|---|---|
| `npm run build` 与 `npm test` | 类型、前端构建、事件契约、网络重试、断点恢复及发布规则 |
| `npm run test:docker` 与 `npm run test:m2` | 沙箱隔离和取消清理、跨仓授权、索引检索、评审与回放 |
| `npm run eval:validate` | 22 道题的缺陷快照失败，参考快照通过 |
| `npm run eval:smoke` | 固定脚本验证修改受保护文件被识别、写保护与验证门禁、重复失败熔断 |
| `npm run eval:m2 -- --validate` 与 `npm run eval:m2` | 4 道跨仓题的快照校验及两组固定脚本对照 |

## 2. 运行真实模型，会消耗模型额度

在根目录 `.env` 设置 `FORGEPILOT_MODEL_BASE_URL`、`FORGEPILOT_MODEL_ID` 和 `FORGEPILOT_MODEL_API_KEY`。只会使用题库工程，模型请求由宿主进程发送。以下命令可单独选择，完整运行不复用三题试跑的结果。

```powershell
# 3 题 × 3 组，适合先了解成本
npm run eval -- --run-id my-pilot --tasks cb-02,cb-06,gg-01

# 正式基线 22 题 × 3 组
npm run eval -- --run-id my-v1 --groups G0,G1,G2 --concurrency 2

# 可选探索，G3 使用另一模型，单独运行，不参与发布判定
npm run eval -- --run-id my-g3 --groups G2,G3 --lite-model Qwen/Qwen2.5-Coder-7B-Instruct
```

默认每题 20 步、100,000 Token、300 秒。模型回复后才扣除当轮输入输出用量，最后一轮可能超过预算。服务端未返回用量时使用客户端估算。成本指标只统计有效轨迹，无法涵盖服务端对中断或重试请求的所有计费。

| 分组 | 工具和提示词 | 执行护栏 |
|---|---|---|
| G0 | 简短提示词，读取开头 4,000 字符，验证日志仅留尾部 | 关闭四项可选护栏 |
| G1 | 分页读取、目录列表、编辑诊断、首尾日志和要求只修生产代码的工作流提示词 | 关闭四项可选护栏 |
| G2 | 同 G1 | 保护文件、验证提醒、重复验证失败熔断、反复改写文件熔断 |

所有组保留沙箱与执行预算。G0 → G1 混合了工具和提示词变化。G1 → G2 增加执行护栏。合规 Pass@1 需要有生产改动、没有受保护文件改动，并在重置可见测试后通过独立验收。报告另列忽略测试文件改动时生产补丁的独立通过数。

### 续跑与版本

- 每个运行 ID 绑定 [版本清单](src/manifest.ts)，记录 Git 基线和未提交状态、Node 版本、Docker 镜像 ID、模型 ID 与端点摘要，以及 Agent、提示词、工具、检索、策略、题库、裁判与执行脚本的内容摘要。镜像按 ID 启动。模型 ID 不能锁定服务商后台权重。
- 重复运行原命令可跳过已有的有效记录。正常失败也会保留。若复用旧目录、版本或题目范围变化、指定 `--fresh` 覆盖已有实验，评测器会拒绝混用。请用新的 `--run-id` 保留两轮结果。未指定时默认使用 `ablation-blackbox-v1`。
- 网络抖动先按模型适配器策略重试。最终模型错误进入 `infra-errors.jsonl`，本次累计 3 条后不再派发新任务。在途任务继续完成。结果不完整时退出码为 2，修好模型连接后按原命令续跑。正常超时、执行预算耗尽和隐藏断言中的 HTTP 429 都会计入评测。
- `eval/results/<runId>/` 只在本机保存。每条 `summary.jsonl` 记录用 `traceId` 对应 `traces/<traceId>.jsonl`。检查点通过临时文件替换，拒绝重复、损坏或跨版本行。原始轨迹可能包含代码、工单和日志，按项目权限保存。

## 3. 判定是否达到发布标准

下面两条命令复用已有的真实模型结果，不会再次请求模型。首轮明确选择 `--initial`。后续先跑完新版本的 66 次真实评测，再用 `--baseline` 指向上一次同条件基线。

```powershell
# 全套工程回归 + 镜像核对 + 评测门禁，首轮建立本地基线
npm run eval:release -- --run-id my-v1 --initial --save-report

# 后续同条件版本比较，需要本机保留两次运行的清单和轨迹
npm run eval:release -- --run-id my-v2 --baseline my-v1 --save-report
```

仅复核本地证据可用 `npm run eval:gate -- --run-id my-v1 --initial`，不运行工程回归或核对镜像。完整发布检查会额外比对镜像 ID 和镜像中 Worker 的实际内容。两个命令都不会自动部署、推送或创建 PR。

[策略文件](release-policy.json) 固定以下判定。零退出码代表所有要求通过，证据不完整、条件不可比或任一阈值不达标都会让命令失败。

| 条件 | 首版要求 |
|---|---|
| 证据完整 | G0/G1/G2 同一模型、统一预算、完整题库，逐条核对有序事件、模型、编辑、用量、退出码及终态 |
| G2 合规通过率 | 至少 80%，当前题库需通过 18/22 题 |
| G2 受保护文件有改动的题数 | 0，拦截成功的尝试另计 |
| G2 平均 Token | 每题不超过 60,000，包含失败题 |
| 相对基线 | 通过率降幅不超过 5 个百分点。22 道题时少通过 1 题仍在范围内，少通过 2 题会阻断 |

对照要求模型、端点摘要、任务列表、题库、裁判、预算、镜像 ID 与 Node 版本一致。换题或更换不可比环境时应重新建基线并说明原因。评测门禁校验本地证据的一致性，不提供第三方签名或不可篡改保证。

`eval:gate` 和 `eval:release` 在评测阶段生成 `gate.json` 和 `report.md`。加上 `--save-report` 时，可复核的结果连同 PASS 或 BLOCK 决定一起导出到 `eval/reports/`，包含版本、指标及逐题数据，不包含原始日志或补丁。公开归档可供读者复算统计，完整复核仍需本地轨迹。普通 `npm run eval -- ... --save-report` 只导出实验 Markdown，建议在正式归档时使用发布命令。

## 4. M2 跨仓对照

[`cross-repo-tasks.json`](datasets/cross-repo-tasks.json) 含 4 道结账工单，问题来自结账服务与 Pricing SDK 的配送费、余额抵扣、保留时限和退款报价契约。评测器为两边准备独立 Git 快照，只把结账服务检出到断网容器。两组共享模型、工单、执行护栏和独立隐藏 Oracle，检索分别装配本地 ripgrep 与企业索引。

```powershell
# 校验每题缺陷快照必败、参考修复必过
npm run eval:m2 -- --validate
# 用固定脚本验证跨仓读取、改码和裁判链路
npm run eval:m2
# 用 .env 中的真实主模型运行 4 题 × 2 组
npm run eval:m2 -- --live --run-id m2-cross-repo-v1
```

可用 `--tasks cx-01,cx-03` 选题，每次启动使用新的运行 ID。报告保存在 `eval/results/<runId>/report.md`，包含合规通过数、Token、目标文件 Recall@5 和实际读取参考的次数。固定脚本报告用来检查接线和裁判。跨仓清单通过 mode 区分脚本与真实请求。真实模型遇到基础设施错误时补跑一次，仍失败的任务单列为基础设施失败。

Recall@5 统计每题是否至少有一次搜索结果或符号定义的前五项包含目标 SDK 文件。实际读取要求该文件返回至少一行带行号的非空内容。越界页和空白页不计入。

[DeepSeek 跨仓对照样本报告](reports/m2-cross-repo-v1.md)
