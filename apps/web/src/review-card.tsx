import type { TaskResult, VerificationEvidence } from "@forgepilot/core-contracts";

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

export function ReviewPanel({ result }: { result: TaskResult }) {
  const card = result.reviewCard;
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
