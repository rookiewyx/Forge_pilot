import { useState } from "react";
import type { IndexedCodeHit, ReviewDecision, TaskResult, TaskStatus, VerificationEvidence } from "@forgepilot/core-contracts";

const groupNames = { source: "实现代码", configuration: "配置", documentation: "文档", tests: "测试" };
const checkNames = { build: "构建", test: "测试", lint: "静态检查" };

function Evidence({ title, check }: { title: string; check: VerificationEvidence }) {
  return <details className="evidence">
    <summary><span>{title}</span><strong className={check.exitCode === 0 ? "exit pass" : "exit fail"}>
      退出码 {check.exitCode}
    </strong></summary>
    <div className="evidence-detail"><code>{check.command.join(" ")}</code><span>{check.durationMs} ms</span></div>
    <pre>{check.summary || "命令无输出"}</pre>
  </details>;
}

function locations(hits: IndexedCodeHit[]) {
  return hits.map((hit) => <li key={[hit.repo, hit.commit, hit.filePath, hit.line, hit.kind].join(":")}>
    <span>{hit.kind === "definition" ? "定义" : hit.kind === "import" ? "导入" : "调用"}</span>
    <code>{hit.repo}@{hit.commit.slice(0, 8)} · {hit.filePath}:{hit.line}</code>
    {hit.snippet && <pre>{hit.snippet}</pre>}
  </li>);
}

export function ReviewPanel({ result, status, decide, download }: {
  result: TaskResult;
  status: TaskStatus;
  decide?: (input: Pick<ReviewDecision, "status" | "note">) => Promise<void>;
  download: (artifact: "patch" | "pr") => Promise<void>;
}) {
  const card = result.reviewCard;
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); } catch (reason) { setError((reason as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="panel result" aria-labelledby="result">
    <div className="panel-head"><h2 id="result">修复评审</h2></div>
    {card && <>
      <h3>修复意图</h3>
      <p>{card.intent}</p>
      <h3>验证证据</h3>
      <div className="evidence-grid">
        <Evidence title="基线测试" check={card.baseline} />
        {card.final.map((check) => <Evidence key={check.kind} title={`最终${checkNames[check.kind]}`} check={check} />)}
      </div>
      <h3>变更文件</h3>
      <ul className="change-groups">{card.changes.map((group) => (
        <li key={group.kind}><span>{groupNames[group.kind]}</span>
          {group.files.map((file) => <code key={file}>{file}</code>)}</li>
      ))}</ul>
      {(card.impactNotice || !!card.impacts?.length) && <>
        <h3>跨仓影响面</h3>
        {card.impactNotice && <p>{card.impactNotice}</p>}
        {card.impacts?.map((impact) => <details className="evidence" key={impact.symbol}>
          <summary><code>{impact.symbol}</code><span>{impact.callers.filter((hit) => hit.kind === "call").length} 处调用</span></summary>
          <ul className="change-groups impact-locations">{locations([...impact.definitions, ...impact.callers])}</ul>
        </details>)}
      </>}
      {card.decision && <>
        <h3>人工评审</h3>
        <p><strong>{card.decision.status === "approved" ? "已采纳" : "已驳回"}</strong> · {card.decision.reviewer} · {
          new Date(card.decision.decidedAt).toLocaleString("zh-CN")}</p>
        {card.decision.note && <p className="review-note">{card.decision.note}</p>}
      </>}
      {!card.decision && decide && <div className="review-decision">
        <label htmlFor="review-note">评审备注（可选）</label>
        <textarea id="review-note" rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} />
        <div className="team-controls">
          <button className="primary" type="button" disabled={busy || status !== "succeeded"}
            onClick={() => void act(() => decide({ status: "approved", note: note.trim() || undefined }))}>采纳</button>
          <button className="secondary" type="button" disabled={busy}
            onClick={() => void act(() => decide({ status: "rejected", note: note.trim() || undefined }))}>驳回</button>
        </div>
      </div>}
      <div className="team-controls review-exports">
        <button className="secondary" type="button" disabled={busy}
          onClick={() => void act(() => download("patch"))}>下载 Git Patch</button>
        <button className="secondary" type="button" disabled={busy}
          onClick={() => void act(() => download("pr"))}>下载 PR 说明</button>
      </div>
      {error && <p className="inline-error" role="alert">{error}</p>}
    </>}
    <details className="patch" open>
      <summary>查看 Git diff</summary>
      <pre aria-label="Git diff">{result.diff.trimEnd().split("\n").map((line, index) => (
        <span key={index} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : undefined}>
          {line}{"\n"}
        </span>
      ))}</pre>
    </details>
    {result.summary && <details className="agent-summary"><summary>Agent 说明</summary><p>{result.summary}</p></details>}
  </section>;
}
