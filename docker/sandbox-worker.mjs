import { execFileSync } from "node:child_process";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

const root = "/workspace";
const operation = process.argv[2];
const request = JSON.parse(await readFile("/dev/stdin", "utf8"));

async function checkedFile(relativePath) {
  const parts = relativePath.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || part === ".git") ||
      /[\\\x00-\x1f\x7f]/.test(relativePath)) {
    throw new Error("Expected a valid workspace-relative file path");
  }
  let path = root;
  for (const part of parts) {
    path = resolve(path, part);
    if ((await lstat(path)).isSymbolicLink()) throw new Error("Symbolic links are unavailable");
  }
  const actual = await realpath(path);
  const stat = await lstat(actual);
  if (!actual.startsWith(root + sep) || !stat.isFile() || stat.size > 256_000 || stat.nlink !== 1) {
    throw new Error("File is outside the workspace or exceeds the file limits");
  }
  return actual;
}

if (operation === "search") {
  const args = ["--json", "--fixed-strings", "--ignore-case", "--max-count", "4",
    "--max-filesize", "256K", "--", request.query, "."];
  let output;
  try {
    output = execFileSync("rg", args, { cwd: root, encoding: "utf8", timeout: 8_000, maxBuffer: 512_000 });
  } catch (error) {
    if (error.status !== 1) throw error;
    output = "";
  }
  const hits = output.split("\n").filter(Boolean).map((line) => JSON.parse(line))
    .filter((row) => row.type === "match" && row.data.path.text)
    .slice(0, 12).map(({ data }) => ({
      filePath: data.path.text.replace(/^\.\//, ""),
      line: data.line_number,
      snippet: (data.lines.text ?? "").trim().slice(0, 250),
    }));
  process.stdout.write(JSON.stringify(hits));
} else if (operation === "read" || operation === "replace") {
  const path = await checkedFile(request.path);
  const original = await readFile(path, "utf8");
  if (original.includes("\0") || original.includes("\ufffd")) throw new Error("Expected a UTF-8 source file");
  if (operation === "read") {
    process.stdout.write(original.slice(0, 8_000));
  } else {
    const start = original.indexOf(request.before);
    if (start < 0 || original.indexOf(request.before, start + 1) !== -1) {
      throw new Error("Expected exactly one occurrence of the text to replace");
    }
    const updated = original.slice(0, start) + request.after + original.slice(start + request.before.length);
    await writeFile(path, updated, "utf8");
  }
} else {
  throw new Error("Unknown workspace operation");
}
