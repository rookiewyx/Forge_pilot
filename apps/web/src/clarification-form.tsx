import { useState } from "react";
import type { FormEvent } from "react";
import { clarificationLabels } from "@forgepilot/core-contracts";
import type { Clarification, PendingInput, TriageAnswers } from "@forgepilot/core-contracts";

export function ClarificationForm({ pending, description, onSubmit }: {
  pending: PendingInput; description: string; onSubmit: (input: Clarification) => Promise<unknown>;
}) {
  const [answers, setAnswers] = useState<TriageAnswers>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const complete = pending.questions.every(({ field }) => answers[field]?.trim());
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !complete || !pending.canAnswer) return;
    setBusy(true);
    setError("");
    try { await onSubmit({ round: pending.round, answers }); }
    catch (reason) {
      setError((reason as Error).message);
      setBusy(false);
    }
  }
  return <div className="clarification">
    <h3>第 {pending.round} 轮 · 原始工单</h3>
    <p className="original">{description}</p>
    {pending.canAnswer ? <form onSubmit={submit}>
      {pending.questions.map(({ field, question }) => <label key={field}>
        {clarificationLabels[field]} · {question}
        <textarea rows={2} maxLength={1000} required disabled={busy} value={answers[field] ?? ""}
          onChange={(event) => setAnswers({ ...answers, [field]: event.target.value })} />
      </label>)}
      <div className="editor-foot">
        <button className="primary" disabled={busy || !complete}>{busy ? "提交中…" : "补充并继续"}</button>
        <span>等待期间未启动容器。请勿填写密钥等敏感信息。</span>
      </div>
      {error && <p className="inline-error" role="alert">{error}</p>}
    </form> : <p>需启用工单分析，并由有执行权限的原提交人在原项目中作答。</p>}
  </div>;
}
