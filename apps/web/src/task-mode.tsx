import { useState } from "react";
import type { FormEvent } from "react";
import { ReviewPanel } from "./review-card.tsx";
import { ClarificationForm } from "./clarification-form.tsx";
import { isTaskTerminal } from "@forgepilot/core-contracts";
import type { useTaskSession } from "./use-task-session.ts";

const label = {
  triaging: "分析中", waiting_input: "待补充",
  queued: "排队中", running: "执行中", succeeded: "验证通过", failed: "执行失败", cancelled: "已取消", interrupted: "已中断",
};
const kinds = {
  triage_result: "分析", clarification: "补充", memory_write: "记忆", memory_recall: "记忆",
  status: "任务", verification: "验证", model_request: "模型",
  model_response: "模型", tool_call: "调用", tool_result: "工具", guardrail: "护栏", review_decision: "评审",
};
const time = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

export function TaskMode({ session }: { session: ReturnType<typeof useTaskSession> }) {
  const { config, id, task, history, status, trace, error, reconnecting, submitting, cancelling,
    selectTask, submit, cancel } = session;
  const [description, setDescription] = useState("");
  const running = status && !isTaskTerminal(status);
  const stepsUsed = trace.reduce((max, event) => Math.max(max, event.step ?? 0), 0);
  const tokensUsed = trace.reduce((sum, event) => sum +
    (event.eventType === "model_response" || event.eventType === "triage_result" ? event.totalTokens ?? 0 : 0), 0);
  const commands = config?.verificationCommands;
  const pending = status === "waiting_input" ? task?.pending : undefined;

  function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit(description);
  }

  return <div className="content">
    <header className="heading">
      <h1>修复任务</h1>
      <p>{config?.mode === "demo" && config.triageEnabled
        ? "离线固定脚本演示。填入示例缺陷并运行，追问时请原样填写「订单正好100元」。"
        : "提交缺陷，在隔离容器内定位、修改并运行测试。"}</p>
    </header>
    <div className="columns">
      <section className="panel editor" aria-labelledby="new-task">
        <div className="panel-head">
          <h2 id="new-task">{pending ? "等待补充" : "新建任务"}</h2>
          {pending ? <button className="text-button" type="button"
            onClick={() => { setDescription(""); selectTask(""); }}>另建任务</button>
            : config?.repo === "shipping-example" && <button
            className="text-button" type="button" onClick={() => setDescription(config.demoDescription)}>填入示例缺陷</button>}
        </div>
        {pending && task ? <ClarificationForm key={id + "-" + pending.round}
          pending={pending} description={task.description} onSubmit={session.clarify} /> : <form onSubmit={submitForm}>
          <label htmlFor="description">缺陷描述</label>
          <textarea id="description" value={description} required minLength={5} maxLength={4000}
            placeholder="说明触发条件、实际结果和预期结果"
            onChange={(event) => setDescription(event.target.value)} />
          <div className="editor-foot">
            <button className="primary" type="submit" disabled={!config || config.permissions?.canRunTask === false || submitting || running || description.trim().length < 5}>
              {submitting ? "提交中…" : "运行修复"}
            </button>
            <span>{description.length} / 4000</span>
          </div>
        </form>}
        {config?.permissions?.canRunTask === false && <p className="connection">当前团队身份无权启动修复。</p>}
        {config && config.memory !== "off" && <p className="memory-notice">
          采纳后会保存工单摘录与源码路径，后续相似任务会将其提供给主模型。
          {config.memory === "remote" && "工单摘录还会发送至向量服务。"}
        </p>}
        {error && <p className="inline-error" role="alert">{error}</p>}
      </section>
      <section className="panel settings" aria-labelledby="runtime">
        <div className="panel-head"><h2 id="runtime">执行环境</h2></div>
        <dl>
          <div><dt>代码仓库</dt><dd>{config ? config.repo || "无授权仓库" : "连接中…"}</dd></div>
          <div><dt>Agent</dt><dd>Pi Agent Core</dd></div>
          {config?.triageEnabled && <div><dt>工单分析</dt><dd>自动检查与追问</dd></div>}
          {config && config.memory !== "off" && <div><dt>项目记忆</dt><dd>{config.memory === "remote" ? "向量接口" : "本地文本匹配"}</dd></div>}
          <div><dt>沙箱</dt><dd>独立 Docker 容器</dd></div>
          <div><dt>检索</dt><dd>{config?.retrieval === "enterprise" ? "企业索引" : "本地 ripgrep"}</dd></div>
          {commands?.build && <div><dt>构建命令</dt><dd><code>{commands.build.join(" ")}</code></dd></div>}
          <div><dt>测试命令</dt><dd>{commands && <code>{commands.test.join(" ")}</code>}</dd></div>
          {commands?.lint && <div><dt>静态检查</dt><dd><code>{commands.lint.join(" ")}</code></dd></div>}
        </dl>
      </section>
    </div>
    <div className={task?.result ? "run-panels has-review" : "run-panels"}>
      {task?.result && <ReviewPanel key={task.id} result={task.result} status={task.status}
        decide={config && config.permissions?.canReview !== false ? session.decide : undefined} download={session.download} />}
      <section className="panel trace" aria-labelledby="trace">
        <div className="panel-head trace-head">
          <div>
            <h2 id="trace">执行轨迹</h2>
            {id && <span className="task-id">任务 {id.slice(0, 8)}</span>}
            {stepsUsed > 0 && <span className="telemetry-pill">步数 {stepsUsed}</span>}
            {tokensUsed > 0 && <span className="telemetry-pill">{config?.mode === "demo" ? "模拟 " : ""}{tokensUsed.toLocaleString("zh-CN")} tokens</span>}
          </div>
          <div className="trace-actions">
            {status && <span className={`status ${status}`} role="status">{label[status]}</span>}
            {running && config?.permissions?.canRunTask !== false && <button className="secondary" type="button" disabled={cancelling} onClick={() => void cancel()}>
              {cancelling ? "取消中…" : "取消任务"}
            </button>}
          </div>
        </div>
        {history.length > 0 && <div className="history-select">
          <label htmlFor="history-task">任务历史</label>
          <select id="history-task" value={id} onChange={(event) => selectTask(event.target.value)}>
            <option value="">选择任务</option>
            {id && !history.some((entry) => entry.id === id) && <option value={id}>{id.slice(0, 8)}</option>}
            {history.map((entry) => <option key={entry.id} value={entry.id}>
              {new Date(entry.createdAt).toLocaleString("zh-CN")} · {label[entry.status]} · {entry.description.slice(0, 32)}
            </option>)}
          </select>
        </div>}
        {task?.failure && (status === "failed" || status === "interrupted") && (
          <div className="failure-banner" role="alert">
            <strong>{status === "interrupted" ? "任务已中断：" : "失败原因："}</strong>{task.failure}
          </div>
        )}
        {reconnecting && <p className="connection" role="status">正在重新连接执行轨迹…</p>}
        {trace.length ? <ol className="timeline" aria-label="任务记录">{trace.map((event) => (
          <li key={event.id} className={`event ${event.status ?? ""}`}>
            <span className="when">{time.format(new Date(event.timestamp))}</span>
            <span className="kind">{kinds[event.eventType]}</span>
            {event.detail ? <details open={event.status === "failed" || event.status === "interrupted"}>
              <summary>{event.title}</summary><pre>{event.detail}</pre>
            </details> : <span className="event-title">{event.title}</span>}
          </li>
        ))}</ol> : <p className="empty">运行任务后，这里会显示工具调用、测试结果和状态变化。</p>}
      </section>
    </div>
  </div>;
}
