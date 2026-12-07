import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { createRoot } from "react-dom/client";
import type { TaskStatus, TraceEvent } from "@forgepilot/core-contracts";
import "./style.css";

interface Config { repo: string; mode: "demo" | "model"; demoDescription: string }
interface Task {
  id: string;
  status: TaskStatus;
  description: string;
  result?: { summary: string; diff: string };
}

const label = {
  queued: "排队中", running: "执行中", succeeded: "验证通过", failed: "执行失败", cancelled: "已取消",
};
const kinds = {
  status: "任务", verification: "验证", model_request: "模型",
  model_response: "模型", tool_call: "调用", tool_result: "工具",
};
const moving = (status: TaskStatus | undefined) => status === "queued" || status === "running";
const time = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  const data = await response.json();
  if (!response.ok) throw new Error(data.message ?? "请求失败，请重试");
  return data as T;
}

function App() {
  const [config, setConfig] = useState<Config>();
  const [description, setDescription] = useState("");
  const [id, setId] = useState(() => localStorage.getItem("forgepilot.lastTask") ?? "");
  const [task, setTask] = useState<Task>();
  const [status, setStatus] = useState<TaskStatus>();
  const [trace, setTrace] = useState<TraceEvent[]>([]);
  const [error, setError] = useState("");
  const [connection, setConnection] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  useEffect(() => {
    void api<Config>("/api/config").then(setConfig).catch((reason: Error) => setError(reason.message));
  }, []);

  useEffect(() => {
    if (!id) return;
    const endpoint = `/api/tasks/${encodeURIComponent(id)}`;
    let disposed = false;
    let stream: EventSource | undefined;
    const load = () => api<Task>(endpoint);
    void load().then((record) => {
      if (disposed) return;
      setTask(record);
      setStatus(record.status);
      stream = new EventSource(endpoint + "/events");
      stream.onopen = () => setConnection(false);
      stream.onerror = () => setConnection(true);
      stream.onmessage = (message) => {
        const event: TraceEvent = JSON.parse(message.data);
        setTrace((previous) => previous.some(({ id }) => id === event.id) ? previous : [...previous, event]);
        if (event.status) setStatus(event.status);
        if (event.status && !moving(event.status)) {
          stream?.close();
          setConnection(false);
          setCancelling(false);
          void load().then((updated) => { if (!disposed) setTask(updated); })
            .catch((reason: Error) => { if (!disposed) setError(reason.message); });
        }
      };
    }).catch((reason: Error) => {
      if (!disposed) {
        localStorage.removeItem("forgepilot.lastTask");
        setId("");
        setStatus(undefined);
        setError(reason.message);
      }
    });
    return () => { disposed = true; stream?.close(); };
  }, [id]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    try {
      const created = await api<{ id: string }>("/api/tasks", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ description }),
      });
      localStorage.setItem("forgepilot.lastTask", created.id);
      setTrace([]);
      setTask(undefined);
      setConnection(false);
      setStatus("queued");
      setId(created.id);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  async function cancel() {
    setCancelling(true);
    setError("");
    try {
      await api(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method: "POST" });
    } catch (reason) {
      setCancelling(false);
      setError((reason as Error).message);
    }
  }

  return <div className="layout">
    <aside className="sidebar" aria-label="工作台">
      <div className="brand"><div className="monogram" aria-hidden="true">F</div><span>ForgePilot</span></div>
      <div className="workspace"><span>工作台</span><a href="/" aria-current="page">修复任务</a></div>
      <div className="environment"><span className="environment-dot" /> 本地工作区</div>
    </aside>
    <main>
      <div className="topline"><span>工作台 <strong>/</strong> 修复任务</span>
        {config && <span className="mode">{config.mode === "demo" ? "示例模式" : "模型模式"}</span>}
      </div>
      <div className="content">
        <header className="heading">
          <h1>修复任务</h1>
          <p>提交缺陷，在隔离容器内定位、修改并运行测试。</p>
        </header>
        <div className="columns">
          <section className="panel editor" aria-labelledby="new-task">
            <div className="panel-head">
              <h2 id="new-task">新建任务</h2>
              {config?.repo === "shipping-example" && <button
                className="text-button" type="button" onClick={() => setDescription(config.demoDescription)}>填入示例缺陷</button>}
            </div>
            <form onSubmit={submit}>
              <label htmlFor="description">缺陷描述</label>
              <textarea id="description" value={description} required minLength={5} maxLength={4000}
                placeholder="说明触发条件、实际结果和预期结果"
                onChange={(event) => setDescription(event.target.value)} />
              <div className="editor-foot">
                <button className="primary" type="submit" disabled={!config || submitting || moving(status) || description.trim().length < 5}>
                  {submitting ? "提交中…" : "运行修复"}
                </button>
                <span>{description.length} / 4000</span>
              </div>
            </form>
            {error && <p className="inline-error" role="alert">{error}</p>}
          </section>
          <section className="panel settings" aria-labelledby="runtime">
            <div className="panel-head"><h2 id="runtime">执行环境</h2></div>
            <dl>
              <div><dt>代码仓库</dt><dd>{config?.repo ?? "连接中…"}</dd></div>
              <div><dt>Agent</dt><dd>Pi Agent Core</dd></div>
              <div><dt>沙箱</dt><dd>独立 Docker 容器</dd></div>
              <div><dt>验证命令</dt><dd><code>npm test</code></dd></div>
            </dl>
          </section>
        </div>
        <section className="panel trace" aria-labelledby="trace">
          <div className="panel-head trace-head">
            <div><h2 id="trace">执行轨迹</h2>{id && <span className="task-id">任务 {id.slice(0, 8)}</span>}</div>
            <div className="trace-actions">
              {status && <span className={`status ${status}`} role="status">{label[status]}</span>}
              {moving(status) && <button className="secondary" type="button" disabled={cancelling} onClick={() => void cancel()}>
                {cancelling ? "取消中…" : "取消任务"}
              </button>}
            </div>
          </div>
          {connection && <p className="connection" role="status">正在重新连接执行轨迹…</p>}
          {trace.length ? <ol className="timeline" aria-label="任务记录">{trace.map((event) => (
            <li key={event.id} className={`event ${event.status ?? ""}`}>
              <span className="when">{time.format(new Date(event.time))}</span>
              <span className="kind">{kinds[event.kind]}</span>
              {event.detail ? <details open={event.status === "failed"}>
                <summary>{event.title}</summary><pre>{event.detail}</pre>
              </details> : <span className="event-title">{event.title}</span>}
            </li>
          ))}</ol> : <p className="empty">运行任务后，这里会显示工具调用、测试结果和状态变化。</p>}
        </section>
        {task?.result && <section className="panel result" aria-labelledby="result">
          <div className="panel-head"><h2 id="result">修复结果</h2></div>
          <p>{task.result.summary}</p>
          <pre>{task.result.diff}</pre>
        </section>}
      </div>
    </main>
  </div>;
}

createRoot(document.getElementById("root")!).render(<App />);
