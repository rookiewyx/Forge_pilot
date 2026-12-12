import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { TaskMode } from "./task-mode.tsx";
import { createTaskClient, listTeamOptions } from "./task-client.ts";
import type { TeamCredentials, TeamOption } from "./task-client.ts";
import { useTaskSession } from "./use-task-session.ts";

function Workbench({ credentials, onSwitch }: { credentials?: TeamCredentials; onSwitch: () => void }) {
  const client = useMemo(() => createTaskClient(credentials), [credentials]);
  const session = useTaskSession(client, credentials?.teamId);
  const { config } = session;
  return <>
    <div className="topline"><span>工作台 <strong>/</strong> 修复任务</span>
      <div className="team-controls">
        {config && <span className="mode">{config.mode === "demo" ? "示例模式" : "模型模式"}</span>}
        {credentials && <button className="secondary" type="button" onClick={onSwitch}>
          切换团队 · {config?.permissions?.userId ?? credentials.teamId}
        </button>}
      </div>
    </div>
    <TaskMode session={session} />
  </>;
}

export function App() {
  const [teams, setTeams] = useState<TeamOption[]>();
  const [teamId, setTeamId] = useState("");
  const [token, setToken] = useState("");
  const [credentials, setCredentials] = useState<TeamCredentials>();
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  useEffect(() => {
    void listTeamOptions().then((options) => {
      setTeams(options);
      setTeamId(options[0]?.id ?? "");
    }).catch((reason: Error) => setError(reason.message));
  }, []);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = { teamId, token: token.trim() };
    setPending(true);
    setError("");
    try {
      await createTaskClient(input).config();
      setCredentials(input);
      setToken("");
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setPending(false);
    }
  }

  return <div className="layout">
    <aside className="sidebar" aria-label="工作台">
      <div className="brand"><div className="monogram" aria-hidden="true">F</div><span>ForgePilot</span></div>
      <div className="workspace"><span>工作台</span><a href="/" aria-current="page">修复任务</a></div>
      <div className="environment"><span className="environment-dot" /> 本地工作区</div>
    </aside>
    <main>
      {teams && (!teams.length || credentials)
        ? <Workbench credentials={credentials} onSwitch={() => { setCredentials(undefined); setError(""); }} />
        : <div className="content">
          {teams && <section className="panel team-signin">
            <div className="panel-head"><h1>团队登录</h1></div>
            <form onSubmit={signIn}>
              <label htmlFor="team">团队</label>
              <select id="team" value={teamId} onChange={(event) => setTeamId(event.target.value)}>
                {teams.map((team) => <option key={team.id} value={team.id}>{team.label}</option>)}
              </select>
              <label htmlFor="team-token">团队凭据</label>
              <input id="team-token" type="password" autoComplete="off" required value={token}
                onChange={(event) => setToken(event.target.value)} />
              <button className="primary" type="submit" disabled={pending || !token.trim()}>
                {pending ? "正在验证…" : "进入工作台"}
              </button>
            </form>
          </section>}
          {!teams && !error && <p role="status">正在连接工作台…</p>}
          {error && <p className="inline-error" role="alert">{error}</p>}
        </div>}
    </main>
  </div>;
}
