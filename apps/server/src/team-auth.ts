import { createHash, timingSafeEqual } from "node:crypto";
import type { AuthContext } from "@forgepilot/core-contracts";
import type { FastifyRequest } from "fastify";
import type { ProjectPolicy } from "./project-config.ts";

declare module "fastify" {
  interface FastifyRequest { forgeAuth: AuthContext | null }
}

const digest = (value: string) => createHash("sha256").update(value).digest();

export function localAuth(repo: string, { retrieval }: ProjectPolicy): AuthContext {
  const allowedRepos = [...new Set([repo, ...(retrieval.type === "enterprise" ? retrieval.allowedRepos : [])])];
  return { userId: "local-operator", teamId: "local", allowedRepos,
    canWriteCode: true, canRunShell: true, canReview: true };
}

export function createTeamAuth(
  teams: ProjectPolicy["teams"], local: AuthContext, credentials: NodeJS.ProcessEnv,
) {
  const catalog = new Map(teams.map((team) => {
    const permissions = {
      teamId: team.id,
      allowedRepos: Object.freeze(team.allowedRepos.filter((repo) => local.allowedRepos.includes(repo))),
      canWriteCode: team.canWriteCode, canRunShell: team.canRunShell, canReview: team.canReview,
    };
    const members = team.members.map(({ userId, tokenEnv }) => {
      const token = credentials[tokenEnv];
      if (!token?.trim() || /\s/.test(token)) throw new Error("缺少有效的团队凭据环境变量 " + tokenEnv);
      return { hash: digest("Bearer " + token), auth: Object.freeze({ userId, ...permissions }) };
    });
    if (new Set(members.map(({ hash }) => hash.toString("hex"))).size !== members.length) {
      throw new Error("同一团队的成员必须使用不同凭据");
    }
    return [team.id, { id: team.id, label: team.label ?? team.id, members }] as const;
  }));
  function authenticate(request: Pick<FastifyRequest, "headers">): AuthContext | null {
    if (!catalog.size) return local;
    const id = request.headers["x-forgepilot-team"];
    if (typeof id !== "string") return null;
    const team = catalog.get(id);
    if (!team) return null;
    const candidate = digest(request.headers.authorization ?? "");
    return team.members.find(({ hash }) => timingSafeEqual(hash, candidate))?.auth ?? null;
  }
  const options = [...catalog.values()].map(({ id, label }) => ({ id, label }));
  return { authenticate, options };
}
