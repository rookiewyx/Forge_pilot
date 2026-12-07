# ForgePilot

ForgePilot M1 接收缺陷描述，在独立 Docker 容器内检出代码、运行 Pi Agent、修改文件并验证测试。React 工作台通过 SSE 显示模型请求、工具执行和测试结果。成功的任务提供 Git diff。

## 本地启动

需要 Node.js 24、npm、Git 和已启动的 Docker Linux 引擎。Windows 可使用 Docker Desktop 的 Linux 容器模式。

```powershell
npm ci
npm run sandbox:build
npm run dev
```

打开 [ForgePilot 工作台](http://127.0.0.1:4310)，点击「填入示例缺陷」和「运行修复」。示例仓库包含一个实际会失败的免运费边界测试。示例模型按固定步骤驱动真实的 Pi Agent 和容器工具，适合离线验证集成流程。一次成功运行应看到基线退出码 1、最终退出码 0、三项测试通过，以及比较符由 `>` 改为 `>=` 的 diff。

容器的网络关闭，镜像在构建时安装 Git 和 ripgrep。Docker Hub 无法连接时，可使用可访问的 Node 官方镜像缓存构建。

```powershell
docker build --build-arg NODE_IMAGE=mirror.gcr.io/library/node:24-bookworm-slim -f docker/sandbox-worker.Dockerfile -t forgepilot-sandbox:m1 .
```

## 接入真实模型和仓库

复制 `.env.example` 为 `.env`，填写 `FORGEPILOT_MODEL_BASE_URL`、`FORGEPILOT_MODEL_ID`，按推理网关要求填写 `FORGEPILOT_MODEL_API_KEY`。模型须支持 OpenAI Chat Completions 流式工具调用。应用会把任务描述和必要的工具返回发给配置的推理端点。

默认仓库是示例仓库。通过 `FORGEPILOT_REPO_PATH` 指定本机已授权的 Git 仓库，沙箱使用该仓库已提交的 `HEAD`，并运行仓库的 `npm test`。项目依赖应能在无网络容器内使用。可以用 `FORGEPILOT_SANDBOX_IMAGE` 指定基于当前沙箱镜像、预装项目依赖的镜像。

M1 面向单机操作，HTTP 服务绑定 `127.0.0.1`。关闭网页后，当前服务进程会继续任务。重新打开工作台可回放当前进程里的最近任务。轨迹记录保存在 `.forgepilot/traces/` 下，服务重启后的任务接续属于后续里程碑。

## 测试

```powershell
npm run build
npm test
npm run test:docker
```

Docker 集成测试使用真实 Pi、容器和 SSE，检查修复前后的测试退出码、工具顺序、diff 与落盘轨迹。
