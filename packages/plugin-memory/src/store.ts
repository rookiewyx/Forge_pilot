import type { MemoryExample } from "@forgepilot/core-contracts";

interface Scope {
  teamId: string;
  repo: string;
  repos: readonly string[];
  taskId: string;
  provider: string;
  vector: number[];
}

export interface MemoryStore {
  put(row: Scope & MemoryExample): Promise<void>;
  nearest(query: Scope): Promise<MemoryExample[]>;
  close(): Promise<void>;
}

export const maxResults = 3;
export const minSimilarity = 0.25;

export async function openSQLite(path: string): Promise<MemoryStore> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout = 1500");
    db.exec("CREATE TABLE IF NOT EXISTS forgepilot_memory_v1 (" +
      "team_id TEXT NOT NULL, repo TEXT NOT NULL, provider TEXT NOT NULL, task_id TEXT NOT NULL," +
      "repos TEXT NOT NULL, description TEXT NOT NULL, files TEXT NOT NULL, embedding TEXT NOT NULL," +
      "PRIMARY KEY (team_id, repo, provider, task_id))");
    const insert = db.prepare("INSERT INTO forgepilot_memory_v1 " +
      "(team_id, repo, provider, task_id, repos, description, files, embedding) VALUES (?,?,?,?,?,?,?,?) " +
      "ON CONFLICT DO NOTHING");
    const query = db.prepare("SELECT task_id, description, files, embedding FROM forgepilot_memory_v1 m " +
      "WHERE team_id = ? AND repo = ? AND provider = ? AND task_id <> ? AND NOT EXISTS (" +
      "SELECT 1 FROM json_each(m.repos) r WHERE r.value NOT IN (SELECT value FROM json_each(?))) " +
      "ORDER BY rowid DESC LIMIT 512");
    return {
      async put(row) {
        insert.run(row.teamId, row.repo, row.provider, row.taskId, JSON.stringify(row.repos),
          row.description, JSON.stringify(row.files), JSON.stringify(row.vector));
      },
      async nearest({ teamId, repo, provider, taskId, repos, vector }) {
        const matches = [];
        for (const row of query.iterate(teamId, repo, provider, taskId, JSON.stringify(repos))) {
          const previous: number[] = JSON.parse(String(row.embedding));
          const score = previous.reduce((sum, value, i) => sum + value * vector[i], 0);
          if (score >= minSimilarity) matches.push({ score, example: { taskId: String(row.task_id),
            description: String(row.description), files: JSON.parse(String(row.files)) as string[] } });
        }
        return matches.sort((a, b) => b.score - a.score || a.example.taskId.localeCompare(b.example.taskId))
          .slice(0, maxResults).map(({ example }) => example);
      },
      async close() { db.close(); },
    };
  } catch (error) { db.close(); throw error; }
}

export async function openPostgres(url: string): Promise<MemoryStore> {
  const { Pool } = await import("pg");
  const pool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 3000,
    statement_timeout: 3000, query_timeout: 4000 });
  pool.on("error", () => console.warn("记忆数据库空闲连接已断开"));
  try {
    await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
    await pool.query("CREATE TABLE IF NOT EXISTS forgepilot_memory_v1 (" +
      "team_id text NOT NULL, repo text NOT NULL, provider text NOT NULL, task_id text NOT NULL," +
      "repos text[] NOT NULL, description text NOT NULL, files text[] NOT NULL, embedding vector NOT NULL," +
      "PRIMARY KEY (team_id, repo, provider, task_id))");
    return {
      async put(row) {
        await pool.query("INSERT INTO forgepilot_memory_v1 " +
          "(team_id, repo, provider, task_id, repos, description, files, embedding) " +
          "VALUES ($1,$2,$3,$4,$5,$6,$7,$8::vector) ON CONFLICT DO NOTHING",
        [row.teamId, row.repo, row.provider, row.taskId, row.repos, row.description, row.files, JSON.stringify(row.vector)]);
      },
      async nearest({ teamId, repo, provider, taskId, repos, vector }) {
        const result = await pool.query<MemoryExample>(
          'WITH permitted AS MATERIALIZED (SELECT task_id, description, files, embedding FROM forgepilot_memory_v1 ' +
          'WHERE team_id=$1 AND repo=$2 AND provider=$3 AND task_id<>$4 AND repos <@ $5::text[]) ' +
          'SELECT task_id AS "taskId", description, files FROM permitted ' +
          'WHERE (embedding <=> $6::vector) <= $7 ORDER BY embedding <=> $6::vector, task_id LIMIT $8',
          [teamId, repo, provider, taskId, repos, JSON.stringify(vector), 1 - minSimilarity, maxResults],
        );
        return result.rows;
      },
      async close() { await pool.end(); },
    };
  } catch (error) { await pool.end(); throw error; }
}
