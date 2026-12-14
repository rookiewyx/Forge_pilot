import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";
import { openPostgres } from "@forgepilot/plugin-memory";
import { verifyMemoryStore } from "./memory-cases.ts";

const docker = async (...args: string[]) =>
  (await promisify(execFile)("docker", args, { timeout: 20_000, windowsHide: true })).stdout.trim();

test("isolated PostgreSQL with pgvector enforces the same memory contract as SQLite", { timeout: 90_000 }, async () => {
  const password = randomUUID();
  const image = process.env.FORGEPILOT_PGVECTOR_IMAGE || "pgvector/pgvector:pg16";
  const id = await docker("run", "-d", "--rm", "--pull=never", "-p", "127.0.0.1::5432",
    "--tmpfs", "/var/lib/postgresql/data:rw,size=384m", "-e", "POSTGRES_PASSWORD=" + password, image);
  assert.match(id, /^[a-f0-9]{64}$/);
  try {
    for (let i = 0; i < 50; i++) {
      const ready = await docker("exec", id, "pg_isready", "-U", "postgres", "-h", "127.0.0.1").catch(() => "");
      if (ready.includes("accepting connections")) break;
      await delay(400);
    }
    const address = await docker("port", id, "5432/tcp");
    assert.match(address, /^127\.0\.0\.1:\d+$/);
    const store = await openPostgres("postgresql://postgres:" + password + "@" + address + "/postgres");
    try { await verifyMemoryStore(store); }
    finally { await store.close(); }
  } finally { await docker("rm", "-f", id); }
});
