# ForgePilot 离线评测基准集与消融实验（`eval/`）

本目录包含 **22 道混合制软件缺陷修复基准题**（18 道多模块企业级种子工程缺陷 + 4 道基于 `commander.js` 与 `dayjs` 历史真实缺陷模式的开源复现题）以及 **SWE-bench 风格的双阶段隐藏 Oracle 消融评测器**。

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
# 第一步（推荐）：先挑 3 道代表题跑 G0/G1/G2 小样本试水（支持断点续跑）
npm run eval -- --run-id trial-3 --groups G0,G1,G2 --tasks cb-02,cb-06,gg-01

# 第二步：跑完全部 22 题消融并归档正式 Markdown 报告至 eval/reports/ablation-v1.md
npm run eval -- --run-id ablation-v1 --groups G0,G1,G2 --concurrency 2 --save-report

# 可选扩展（G3 跨模型大小对比）：增加轻量模型 + G2 完整护栏组
npm run eval -- --run-id ablation-v1 --groups G0,G1,G2,G3 --lite-model Qwen/Qwen2.5-Coder-7B-Instruct --save-report
```

所有执行过程均生成与主服务端一致的 `schemaVersion: 1` JSONL 轨迹（位于 `eval/results/<runId>/traces/`），且每跑完一题实时保存 `summary.jsonl` 检查点，中途中断后重跑会自动跳过已完成任务。
