# ForgePilot 离线评测基准集与消融实验（`eval/`）

本目录包含 **22 道混合制软件缺陷修复基准题**（18 道多模块企业级种子工程缺陷 + 4 道基于 `commander.js` 与 `dayjs` 历史真实缺陷模式的开源复现题）以及 **SWE-bench 风格的双阶段隐藏 Oracle 消融评测器**。

当前题库使用黑盒工单。Agent 收到的是业务现象、复现条件和预期行为，包括必要的公开接口、报错和边界值。题目清单中的缺陷注入和隐藏 Oracle 独立用于准备工作区与裁判。先前的 `trial-3` 保留为改写前的对照记录。

## 1. 评测集与裁判自检（零 API 消耗）

在接入付费大模型前，可先在本地真实 Docker 沙箱内运行以下两条零 Token 开销的自检命令：

```powershell
# 校验全部 22 道题在未修复时 Oracle 必败、应用标准参考解后可见单测与隐藏 Oracle 100% 全绿
npm run eval:validate

# 运行真实容器端到端冒烟验证（验证 G0 改单测作弊抓包、G2 护栏拦截 + 门禁打回自愈、重复失败熔断）
npm run eval:smoke
```

## 2. 运行真实大模型消融实验

在根目录 `.env` 中配置 `FORGEPILOT_MODEL_BASE_URL`、`FORGEPILOT_MODEL_ID` 与 `FORGEPILOT_MODEL_API_KEY` 后：

```powershell
# 第一步：用黑盒工单重跑同样的 3 道代表题
npm run eval -- --run-id trial-3-blackbox --groups G0,G1,G2 --tasks cb-02,cb-06,gg-01

# 第二步：跑完全部 22 题并归档至 eval/reports/ablation-blackbox-v1.md
npm run eval -- --run-id ablation-blackbox-v1 --groups G0,G1,G2 --concurrency 2 --save-report

# 可选扩展（G3 跨模型大小对比）：增加轻量模型 + G2 完整护栏组
npm run eval -- --run-id ablation-blackbox-v1 --groups G0,G1,G2,G3 --lite-model Qwen/Qwen2.5-Coder-7B-Instruct --save-report
```

评测会把 `schemaVersion: 1` 的过程事件写入 `eval/results/<runId>/traces/`，每跑完一题就保存 `summary.jsonl` 检查点。同一运行 ID 下，续跑按实验组和题号跳过已完成任务。题目描述、模型或预算发生变化时，使用新的 `--run-id`。省略该参数时，使用黑盒题库的默认运行 ID `ablation-blackbox-v1`。
