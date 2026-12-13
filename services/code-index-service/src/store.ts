import { DatabaseSync } from "node:sqlite";
import type { IndexedChange, IndexedCodeHit, ReadFileRange, SymbolImpact } from "@forgepilot/core-contracts";

export interface SearchBackend {
  search(query: string, repos: readonly string[], limit: number): IndexedCodeHit[];
}

export interface SymbolDefinition {
  symbol: string;
  line: number;
  endLine: number;
  snippet: string;
}

export interface SymbolReference {
  symbol: string;
  source: string;
  sourceKind: "file" | "package";
  kind: "import" | "call";
  line: number;
  snippet: string;
}

export interface IndexedFile {
  path: string;
  content: string;
  modulePath: string;
  definitions: SymbolDefinition[];
  references: SymbolReference[];
}

export interface Snapshot {
  repo: string;
  commit: string;
  packageName: string | null;
}

function parameters(values: readonly unknown[]): string {
  return values.map(() => "?").join(", ");
}

const schema = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS repositories (
    repo TEXT PRIMARY KEY, commit_sha TEXT NOT NULL, package_name TEXT
  );
  CREATE TABLE IF NOT EXISTS indexed_files (
    id INTEGER PRIMARY KEY,
    repo TEXT NOT NULL REFERENCES repositories(repo) ON DELETE CASCADE,
    file_path TEXT NOT NULL, content TEXT NOT NULL, module_path TEXT NOT NULL,
    UNIQUE (repo, file_path)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS code_trigram USING fts5(
    content, content='indexed_files', content_rowid='id', tokenize='trigram'
  );
  CREATE TRIGGER IF NOT EXISTS index_insert AFTER INSERT ON indexed_files BEGIN
    INSERT INTO code_trigram(rowid, content) VALUES (new.id, new.content);
  END;
  CREATE TRIGGER IF NOT EXISTS index_delete AFTER DELETE ON indexed_files BEGIN
    INSERT INTO code_trigram(code_trigram, rowid, content) VALUES ('delete', old.id, old.content);
  END;

  CREATE TABLE IF NOT EXISTS ast_definitions (
    file_id INTEGER NOT NULL REFERENCES indexed_files(id) ON DELETE CASCADE,
    symbol TEXT NOT NULL, line INTEGER NOT NULL, end_line INTEGER NOT NULL, snippet TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS def_symbol ON ast_definitions(symbol, file_id);
  CREATE INDEX IF NOT EXISTS def_file ON ast_definitions(file_id, line, end_line);

  CREATE TABLE IF NOT EXISTS ast_references (
    file_id INTEGER NOT NULL REFERENCES indexed_files(id) ON DELETE CASCADE,
    symbol TEXT NOT NULL, source TEXT NOT NULL, source_kind TEXT NOT NULL,
    kind TEXT NOT NULL, line INTEGER NOT NULL, snippet TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ref_symbol ON ast_references(symbol, source);
  CREATE INDEX IF NOT EXISTS ref_file ON ast_references(file_id);
`;

export class CodeIndexStore implements SearchBackend {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(schema);
  }

  close(): void {
    this.db.close();
  }

  isCurrent({ repo, commit, packageName }: Snapshot): boolean {
    const row = this.db.prepare("SELECT commit_sha, package_name FROM repositories WHERE repo = ?").get(repo);
    return row?.commit_sha === commit && row.package_name === packageName;
  }

  async replaceRepository(snapshot: Snapshot, files: AsyncIterable<IndexedFile>): Promise<number> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM repositories WHERE repo = ?").run(snapshot.repo);
      this.db.prepare("INSERT INTO repositories VALUES (?, ?, ?)").run(snapshot.repo, snapshot.commit, snapshot.packageName);
      const insertFile = this.db.prepare("INSERT INTO indexed_files (repo, file_path, content, module_path) VALUES (?, ?, ?, ?)");
      const insertDefinition = this.db.prepare("INSERT INTO ast_definitions VALUES (?, ?, ?, ?, ?)");
      const insertReference = this.db.prepare("INSERT INTO ast_references VALUES (?, ?, ?, ?, ?, ?, ?)");
      let count = 0;
      for await (const file of files) {
        const { lastInsertRowid } = insertFile.run(snapshot.repo, file.path, file.content, file.modulePath);
        for (const d of file.definitions) insertDefinition.run(lastInsertRowid, d.symbol, d.line, d.endLine, d.snippet);
        for (const r of file.references) insertReference.run(lastInsertRowid, r.symbol, r.source, r.sourceKind, r.kind, r.line, r.snippet);
        count++;
      }
      this.db.exec("COMMIT");
      return count;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  search(query: string, repos: readonly string[], limit: number): IndexedCodeHit[] {
    if (!repos.length) return [];
    const useFts = [...query].length >= 3;
    const search = useFts
      ? "FROM code_trigram JOIN indexed_files f ON f.id = code_trigram.rowid WHERE code_trigram MATCH ?"
      : "FROM indexed_files f WHERE instr(lower(f.content), lower(?)) > 0";
    const literal = useFts ? '"' + query.replaceAll('"', '""') + '"' : query;
    const candidates = this.db.prepare(`
      SELECT f.repo, f.file_path AS filePath, f.content,
        (SELECT commit_sha FROM repositories WHERE repo = f.repo) AS "commit"
      ${search} AND f.repo IN (${parameters(repos)})
    `).iterate(literal, ...repos);
    const hits: IndexedCodeHit[] = [];
    const needle = query.toLowerCase();
    for (const candidate of candidates) {
      const { repo, filePath, content, commit } = candidate as Record<"repo" | "filePath" | "content" | "commit", string>;
      const lines = content.split(/\r?\n/);
      for (const [index, line] of lines.entries()) {
        const match = line.toLowerCase().indexOf(needle);
        if (match < 0) continue;
        hits.push({ repo, commit, filePath, line: index + 1, snippet: line.slice(Math.max(0, match - 60), match + 185).trim() });
        if (hits.length >= limit) return hits;
      }
    }
    return hits;
  }

  private readSnapshot<T>(query: () => T): T {
    this.db.exec("BEGIN DEFERRED");
    try {
      const result = query();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  traceImpact(symbol: string, repos: readonly string[], limit: number, definingRepo?: string): SymbolImpact {
    return this.readSnapshot(() => this.queryImpact(symbol, repos, limit, definingRepo));
  }

  private queryImpact(symbol: string, repos: readonly string[], limit: number, definingRepo?: string,
    changedFiles?: readonly number[]): SymbolImpact {
    if (!repos.length || (definingRepo && !repos.includes(definingRepo))) return { symbol, definitions: [], callers: [] };
    const scope = definingRepo ? [definingRepo] : repos;
    const targets = this.db.prepare(`
      SELECT f.id AS fileId, f.repo, p.commit_sha AS "commit", f.file_path AS filePath, d.line, d.snippet, 'definition' AS kind
      FROM ast_definitions d JOIN indexed_files f ON d.file_id = f.id JOIN repositories p ON p.repo = f.repo
      WHERE d.symbol = ? AND f.repo IN (${parameters(scope)})
        ${changedFiles ? "AND d.file_id IN (" + parameters(changedFiles) + ")" : ""}
      ORDER BY f.repo, f.file_path, d.line LIMIT ?
    `).all(symbol, ...scope, ...(changedFiles ?? []), limit) as unknown as (IndexedCodeHit & { fileId: number })[];
    const definitions = targets.map(({ fileId, ...hit }) => hit);
    if (!definitions.length) return { symbol, definitions, callers: [] };
    // Keep references bound to the displayed definitions, including same-named default exports.
    const targetIds = targets.map(({ fileId }) => fileId);
    const callers = this.db.prepare(`
      SELECT DISTINCT f.repo, p.commit_sha AS "commit", f.file_path AS filePath, r.line, r.snippet, r.kind
      FROM ast_references r JOIN indexed_files f ON r.file_id = f.id JOIN repositories p ON p.repo = f.repo
      WHERE r.symbol = ? AND f.repo IN (${parameters(repos)}) AND EXISTS (
        SELECT 1 FROM indexed_files target
        JOIN repositories origin ON origin.repo = target.repo
        WHERE target.id IN (${parameters(targetIds)}) AND (
          (r.source_kind = 'package' AND r.source = origin.package_name
            ${changedFiles ? `AND NOT EXISTS (
              SELECT 1 FROM ast_definitions other JOIN indexed_files sibling ON sibling.id = other.file_id
              WHERE other.symbol = r.symbol AND sibling.repo = target.repo AND sibling.id <> target.id
            )` : ""})
          OR (r.source_kind = 'file' AND f.repo = target.repo AND (
            r.source = target.module_path OR r.source || '/index' = target.module_path
            OR (r.source = '' AND target.module_path = 'index')
          ))
        )
      )
      ORDER BY (r.kind = 'call') DESC, f.repo, f.file_path, r.line LIMIT ?
    `).all(symbol, ...repos, ...targetIds, limit) as unknown as IndexedCodeHit[];
    return { symbol, definitions, callers };
  }

  traceChanges(repo: string, commit: string, changes: readonly IndexedChange[], repos: readonly string[]): SymbolImpact[] | null {
    if (!repos.includes(repo)) return null;
    return this.readSnapshot(() => {
      const current = this.db.prepare("SELECT commit_sha FROM repositories WHERE repo = ?").get(repo);
      if (current?.commit_sha !== commit) return null;
      const select = this.db.prepare(`
        SELECT DISTINCT d.symbol, d.file_id FROM ast_definitions d JOIN indexed_files f ON f.id = d.file_id
        WHERE f.repo = ? AND f.file_path = ? AND d.line <= ? AND d.end_line >= ? ORDER BY d.symbol LIMIT 5
      `);
      const symbols = new Map<string, Set<number>>();
      for (const { filePath, startLine, endLine, insertionAfter } of changes) {
        // For an insertion, the export must span both sides of the gap.
        for (const row of select.all(repo, filePath, endLine, insertionAfter ? startLine + 1 : startLine)) {
          const name = row.symbol as string;
          if (!symbols.has(name) && symbols.size < 5) symbols.set(name, new Set());
          symbols.get(name)?.add(row.file_id as number);
        }
      }
      return [...symbols].map(([symbol, files]) => this.queryImpact(symbol, repos, 3, repo, [...files]));
    });
  }

  readFile(repo: string, filePath: string, range: ReadFileRange, commit?: string) {
    const row = this.db.prepare(`
      SELECT p.commit_sha AS "commit", f.content
      FROM indexed_files f JOIN repositories p ON p.repo = f.repo
      WHERE f.repo = ? AND f.file_path = ?
    `).get(repo, filePath) as { commit: string; content: string } | undefined;
    if (!row || (commit && commit !== row.commit)) return null;
    const lines = row.content.split(/\r?\n/);
    if (lines.at(-1) === "" && lines.length > 1) lines.pop();
    const start = range.startLine ?? 1;
    const page: string[] = [];
    let lineNumber = start;
    let chars = 0;
    const end = Math.min(range.endLine ?? start + 199, start + 199, lines.length);
    for (; lineNumber <= end; lineNumber++) {
      const line = lines[lineNumber - 1];
      const display = line.length > 1200 ? line.slice(0, 1200) + " [行过长，已截断]" : line;
      const text = `${lineNumber} | ${display}`;
      if (chars + text.length > 7000) break;
      chars += text.length + 1;
      page.push(text);
    }
    const position = page.length ? `第 ${start}-${lineNumber - 1} 行` : "指定行超出文件范围";
    const next = lineNumber <= lines.length ? `\n[可传 startLine=${lineNumber} 继续读取]` : "";
    return { repo, commit: row.commit, filePath,
      text: `[跨仓只读参考：${repo}@${row.commit} · ${filePath} | ${position} / 共 ${lines.length} 行]\n${page.join("\n")}${next}` };
  }
}
