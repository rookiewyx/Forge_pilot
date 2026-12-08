import { TaskMode } from "./task-mode.tsx";
import { useTaskSession } from "./use-task-session.ts";

export function App() {
  const session = useTaskSession();
  const { config } = session;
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
      <TaskMode session={session} />
    </main>
  </div>;
}
