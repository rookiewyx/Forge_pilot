import { execFileSync } from "node:child_process";
import { lstat, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

const root = resolve(process.env.FORGEPILOT_WORKSPACE_ROOT || "/workspace");
const operation = process.argv[2];
const stdinChunks = [];
for await (const chunk of process.stdin) stdinChunks.push(Buffer.from(chunk));
const request = JSON.parse(Buffer.concat(stdinChunks).toString("utf8"));

function parseSegments(relativePath, allowEmpty = false) {
  if (allowEmpty && (!relativePath || relativePath === ".")) return [];
  if (typeof relativePath !== "string" || /[\\\x00-\x1f\x7f:]/.test(relativePath)) {
    throw new Error("Expected a valid workspace-relative file path");
  }
  const parts = relativePath.replace(/^\/+|\/+$/g, "").split("/");
  if (allowEmpty && parts.length === 1 && parts[0] === "") return [];
  if (parts.some((part) => !part || part === "." || part === ".." || part === ".git")) {
    throw new Error("Expected a valid workspace-relative file path");
  }
  return parts;
}

async function resolveInsideRoot(relativePath, allowEmpty = false) {
  const parts = parseSegments(relativePath, allowEmpty);
  const rootReal = await realpath(root);
  let current = rootReal;
  for (const part of parts) {
    current = resolve(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new Error("Symbolic links are unavailable");
  }
  const actual = await realpath(current);
  if (actual !== rootReal && !actual.startsWith(rootReal + sep)) {
    throw new Error("Path is outside the workspace");
  }
  return { actual, rootReal, stat: await lstat(actual) };
}

async function checkedFile(relativePath) {
  const { actual, stat } = await resolveInsideRoot(relativePath, false);
  if (!stat.isFile() || stat.size > 512_000 || stat.nlink !== 1) {
    throw new Error("File is outside the workspace or exceeds the file limits");
  }
  return actual;
}

async function checkedDirectory(relativeDir) {
  const { actual, rootReal, stat } = await resolveInsideRoot(relativeDir, true);
  if (!stat.isDirectory()) throw new Error("Expected a valid workspace directory");
  return { actual, rootReal };
}

async function walkDirectory(directory, rootReal, bucket, depth = 0) {
  if (depth > 8 || bucket.length >= 2_000) return;
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.isSymbolicLink()) continue;
    const full = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      await walkDirectory(full, rootReal, bucket, depth + 1);
    } else if (entry.isFile()) {
      bucket.push(relative(rootReal, full).split(sep).join("/"));
      if (bucket.length >= 2_000) return;
    }
  }
}

function findOccurrences(haystack, needle) {
  const indices = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    indices.push(idx);
    // Overlapping occurrences still make the edit ambiguous ("aa" in "aaa").
    pos = idx + 1;
  }
  return indices;
}

if (operation === "list") {
  const { actual, rootReal } = await checkedDirectory(request.directory ?? "");
  let files;
  try {
    const output = execFileSync("rg", [
      "--files", "--hidden", "--glob", "!.git", "--glob", "!node_modules",
    ], { cwd: actual, encoding: "utf8", timeout: 5_000, maxBuffer: 512_000 });
    const basePrefix = relative(rootReal, actual).split(sep).filter(Boolean).join("/");
    files = output.split(/\r?\n/).filter(Boolean).map((entry) => {
      const normalized = entry.split(sep).join("/").replace(/^\.\//, "");
      return basePrefix ? `${basePrefix}/${normalized}` : normalized;
    });
  } catch (error) {
    if (error.status === 1) {
      files = [];
    } else if (error.code === "ENOENT") {
      files = [];
      await walkDirectory(actual, rootReal, files);
    } else {
      throw error;
    }
  }
  files.sort((left, right) => left.localeCompare(right));
  const limit = 200;
  const listed = files.slice(0, limit);
  if (files.length > limit) {
    listed.push(`... (共 ${files.length} 个文件，已省略其余 ${files.length - limit} 个，请传入子目录缩小范围)`);
  }
  process.stdout.write(JSON.stringify(listed));
} else if (operation === "search") {
  const args = ["--json", "--fixed-strings", "--ignore-case", "--max-count", "4",
    "--max-filesize", "256K", "--", request.query, "."];
  let output;
  try {
    output = execFileSync("rg", args, { cwd: root, encoding: "utf8", timeout: 8_000, maxBuffer: 512_000 });
  } catch (error) {
    if (error.status !== 1) throw error;
    output = "";
  }
  const hits = output.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
    .filter((row) => row.type === "match" && row.data.path.text)
    .slice(0, 12).map(({ data }) => ({
      filePath: data.path.text.split(sep).join("/").replace(/^\.\//, ""),
      line: data.line_number,
      snippet: (data.lines.text ?? "").trim().slice(0, 250),
    }));
  process.stdout.write(JSON.stringify(hits));
} else if (operation === "read") {
  const path = await checkedFile(request.path);
  const original = await readFile(path, "utf8");
  if (original.includes("\0") || original.includes("\ufffd")) throw new Error("Expected a UTF-8 source file");
  if (request.raw) {
    process.stdout.write(original.slice(0, 4_000));
  } else if (original.length === 0) {
    process.stdout.write(`[文件: ${request.path} | 空文件 (0 行)]`);
  } else {
    const rawLines = original.replace(/\r\n/g, "\n").split("\n");
    const lines = rawLines.length > 1 && rawLines.at(-1) === "" ? rawLines.slice(0, -1) : rawLines;
    const total = lines.length;
    const start = Math.max(1, Math.trunc(Number(request.startLine) || 1));
    if (start > total) {
      process.stdout.write(`[文件: ${request.path} | 请求起始行 ${start} 超出总行数 ${total}]`);
    } else {
      const requestedEnd = request.endLine ? Math.max(start, Math.trunc(Number(request.endLine))) : start + 199;
      const maxEnd = Math.min(total, start + 399, requestedEnd);
      const rendered = [];
      let chars = 0;
      let actualEnd = start - 1;
      for (let lineNo = start; lineNo <= maxEnd; lineNo += 1) {
        const formatted = `${lineNo} | ${lines[lineNo - 1]}`;
        if (rendered.length > 0 && chars + formatted.length > 12_000) break;
        rendered.push(formatted.slice(0, 12_000));
        chars += formatted.length + 1;
        actualEnd = lineNo;
      }
      const header = `[文件: ${request.path} | 第 ${start}-${actualEnd} 行 / 共 ${total} 行]`;
      const footer = actualEnd < total
        ? `\n[已截断：后续还有 ${total - actualEnd} 行，可传 startLine=${actualEnd + 1} 继续读取]`
        : "";
      process.stdout.write(`${header}\n${rendered.join("\n")}${footer}`);
    }
  }
} else if (operation === "replace") {
  const path = await checkedFile(request.path);
  const original = await readFile(path, "utf8");
  if (original.includes("\0") || original.includes("\ufffd")) throw new Error("Expected a UTF-8 source file");
  if (request.raw) {
    const start = original.indexOf(request.before);
    if (start < 0 || original.indexOf(request.before, start + 1) !== -1) {
      throw new Error("Expected exactly one occurrence of the text to replace");
    }
    await writeFile(path, original.slice(0, start) + request.after + original.slice(start + request.before.length), "utf8");
  } else {
    let needle = request.before;
    let replacement = request.after;
    let matches = findOccurrences(original, needle);
    if (matches.length === 0 && original.includes("\r\n") && !needle.includes("\r\n")) {
      const crlfNeedle = needle.replace(/\n/g, "\r\n");
      const crlfMatches = findOccurrences(original, crlfNeedle);
      if (crlfMatches.length > 0) {
        needle = crlfNeedle;
        replacement = replacement.replace(/\r?\n/g, "\r\n");
        matches = crlfMatches;
      }
    }
    if (matches.length === 0) {
      throw new Error(`未在 ${request.path} 中找到匹配的 before 原文（0 处匹配）。请先调用 read_file 核对最新源码与缩进，注意不要包含行号前缀（如 "1 | "）。`);
    }
    if (matches.length > 1) {
      const lineNumbers = matches.slice(0, 5).map((idx) => original.slice(0, idx).split("\n").length);
      const suffix = matches.length > 5 ? " 等" : "";
      throw new Error(`目标文本在 ${request.path} 中匹配到 ${matches.length} 处（位于第 ${lineNumbers.join(", ")}${suffix} 行），无法唯一替换。请在 before 中补充上下文行使其唯一。`);
    }
    const start = matches[0];
    const updated = original.slice(0, start) + replacement + original.slice(start + needle.length);
    await writeFile(path, updated, "utf8");
  }
} else {
  throw new Error("Unknown workspace operation");
}
