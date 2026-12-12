import { execFile, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { indexedCommitPattern, isIndexFilePath } from "@forgepilot/core-contracts";
import { loadIndexConfig } from "./config.ts";
import type { IndexRepository } from "./config.ts";
import { CodeIndexStore } from "./store.ts";
import type { IndexedFile, Snapshot } from "./store.ts";
import { createSymbolIndexer, modulePath } from "./symbols.ts";

const run = promisify(execFile);
const fileLimit = 512 * 1024;
const textExtensions = /\.(?:[cm]?[jt]s|[jt]sx|json|md|txt|ya?ml|toml|sql|py|go|rs|java|cs|rb|proto|graphql|css|html)$/i;
const decoder = new TextDecoder("utf-8", { fatal: true });

interface GitBlob {
  id: string;
  path: string;
  size: number;
}

async function git(repo: string, ...args: string[]): Promise<Buffer> {
  const { stdout } = await run("git", ["-C", repo, ...args], { encoding: "buffer", maxBuffer: 32 * 1024 * 1024 });
  return stdout;
}

function text(buffer: Uint8Array): string | null {
  if (buffer.includes(0)) return null;
  try { return decoder.decode(buffer); } catch { return null; }
}

async function trackedFiles(repo: string, commit: string): Promise<GitBlob[]> {
  const entries = await git(repo, "ls-tree", "-r", "-l", "-z", "--full-tree", commit);
  const files: GitBlob[] = [];
  for (const entry of entries.toString("utf8").split("\0")) {
    const parsed = /^(100644|100755) blob ([0-9a-f]+) +(\d+)\t(.+)$/.exec(entry);
    if (!parsed) continue;
    const [, , id, rawSize, path] = parsed;
    const size = Number(rawSize);
    if (size > fileLimit || !isIndexFilePath(path) || !textExtensions.test(path)) continue;
    files.push({ id, path, size });
  }
  return files;
}

async function packageAt(repo: string, files: GitBlob[]): Promise<string | null> {
  const manifest = files.find((file) => file.path === "package.json");
  if (!manifest) return null;
  const content = text(await git(repo, "cat-file", "blob", manifest.id));
  try {
    const name: unknown = content && JSON.parse(content).name;
    return typeof name === "string" && name.length <= 200 && /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) ? name : null;
  } catch {
    return null;
  }
}

async function* readBlobs(repo: string, files: GitBlob[]) {
  const child = spawn("git", ["-C", repo, "cat-file", "--batch"]);
  const stdout = child.stdout.iterator();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
  const exited = new Promise<number | null>((done) => {
    child.once("close", done);
    child.once("error", () => done(null));
  });
  child.stdin.on("error", () => {});
  let buffer = Buffer.alloc(0);
  async function fill() {
    const chunk = await stdout.next();
    if (chunk.done) throw new Error("读取 Git blob 失败 " + stderr);
    buffer = Buffer.concat([buffer, chunk.value]);
  }
  try {
    for (const file of files) {
      child.stdin.write(file.id + "\n");
      while (buffer.indexOf(10) === -1) await fill();
      const newline = buffer.indexOf(10);
      if (buffer.toString("ascii", 0, newline) !== file.id + " blob " + file.size) {
        throw new Error("Git blob 与索引快照不匹配 " + file.path);
      }
      const end = newline + 1 + file.size;
      while (buffer.length <= end) await fill();
      if (buffer[end] !== 10) throw new Error("Git blob 边界无效 " + file.path);
      const content = text(buffer.subarray(newline + 1, end));
      buffer = buffer.subarray(end + 1);
      if (content !== null) yield { path: file.path, content };
    }
    child.stdin.end();
    if (await exited !== 0) throw new Error("读取 Git blob 失败 " + stderr);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}

export async function indexRepositories(store: CodeIndexStore, repositories: readonly IndexRepository[]) {
  const symbols = await createSymbolIndexer();
  const results: (Snapshot & { files: number | null })[] = [];
  try {
    for (const { id, path, packageName } of repositories) {
      const commit = (await git(path, "rev-parse", "--verify", "HEAD^{commit}")).toString("ascii").trim();
      if (!indexedCommitPattern.test(commit)) throw new Error("无效的 Git HEAD " + path);
      const files = await trackedFiles(path, commit);
      const snapshot = { repo: id, commit, packageName: packageName ?? await packageAt(path, files) };
      async function* indexFiles(): AsyncGenerator<IndexedFile> {
        for await (const file of readBlobs(path, files)) {
          yield { ...file, modulePath: modulePath(file.path), ...symbols.analyze(file.path, file.content) };
        }
      }
      const count = store.isCurrent(snapshot) ? null : await store.replaceRepository(snapshot, indexFiles());
      results.push({ ...snapshot, files: count });
    }
  } finally {
    symbols.close();
  }
  return results;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { config: { type: "string" } } });
  const config = await loadIndexConfig(values.config ?? process.env.FORGEPILOT_INDEX_CONFIG ??
    resolve(".forgepilot", "index.config.json"));
  await mkdir(dirname(config.database), { recursive: true });
  const store = new CodeIndexStore(config.database);
  try {
    for (const result of await indexRepositories(store, config.repositories)) {
      console.log("索引 " + result.repo + "@" + result.commit.slice(0, 8) +
        (result.files === null ? " 已是当前提交" : "，文件数 " + result.files));
    }
  } finally {
    store.close();
  }
}
