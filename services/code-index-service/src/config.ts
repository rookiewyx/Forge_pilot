import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";

export const repoId = z.string().min(1).max(200).regex(/^[\w@.-]+(?:\/[\w@.-]+)*$/);
const packageName = z.string().min(1).max(200).regex(/^(?:@[\w.-]+\/)?[\w.-]+$/);

const configSchema = z.strictObject({
  database: z.string().min(1),
  repositories: z.array(z.strictObject({
    id: repoId,
    path: z.string().min(1),
    packageName: packageName.optional(),
  })).min(1),
}).refine(({ repositories }) => new Set(repositories.map(({ id }) => id)).size === repositories.length,
  "索引仓库 ID 必须唯一");

export type IndexRepository = z.infer<typeof configSchema>["repositories"][number];

export async function loadIndexConfig(configPath: string) {
  const file = resolve(configPath);
  const config = configSchema.parse(JSON.parse(await readFile(file, "utf8")));
  const root = dirname(file);
  return {
    database: resolve(root, config.database),
    repositories: config.repositories.map((repo) => ({ ...repo, path: resolve(root, repo.path) })),
  };
}
