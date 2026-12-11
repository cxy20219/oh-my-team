import { randomUUID } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensurePrivateDir, teamRoot, writePrivateFile } from "./state.js";
import type { TeamPlan } from "./types.js";

export interface PlanFile {
  version: 1;
  base?: string;
  plan: TeamPlan;
  updatedAt: string;
}

export function planFile(projectRoot: string): string {
  return join(teamRoot(projectRoot), "plan.json");
}

export async function writePlan(
  projectRoot: string,
  plan: TeamPlan,
  base?: string,
): Promise<PlanFile> {
  const value: PlanFile = {
    version: 1,
    ...(base ? { base } : {}),
    plan,
    updatedAt: new Date().toISOString(),
  };
  const path = planFile(projectRoot);
  await ensurePrivateDir(dirname(path));
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writePrivateFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, path);
  return value;
}

export async function readPlan(projectRoot: string): Promise<PlanFile | undefined> {
  try {
    const raw = await readFile(planFile(projectRoot), "utf8");
    const value = JSON.parse(raw) as PlanFile;
    if (value.version !== 1 || !value.plan || !Array.isArray(value.plan.workstreams)) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

export function validatePlan(plan: unknown): string[] {
  const errors: string[] = [];
  if (!plan || typeof plan !== "object") {
    return ["plan must be an object"];
  }
  const value = plan as Partial<TeamPlan>;
  if (typeof value.goal !== "string" || !value.goal.trim()) {
    errors.push("goal is required");
  }
  if (!Array.isArray(value.acceptance) || value.acceptance.length === 0) {
    errors.push("acceptance must be a non-empty array");
  } else if (value.acceptance.some((item) => typeof item !== "string" || !item.trim())) {
    errors.push("acceptance entries must be non-empty strings");
  }
  if (!Array.isArray(value.workstreams) || value.workstreams.length === 0) {
    errors.push("workstreams must be a non-empty array");
    return errors;
  }

  const roles = new Set<string>();
  const agents = new Set<string>();
  const reservedRoles = new Set(["chief", "build", "plan", "general", "explore"]);
  for (const [index, workstream] of value.workstreams.entries()) {
    if (!workstream || typeof workstream !== "object") {
      errors.push(`workstreams[${index}] must be an object`);
      continue;
    }
    if (typeof workstream.role !== "string" || !workstream.role.trim()) {
      errors.push(`workstreams[${index}].role is required`);
    } else if (reservedRoles.has(workstream.role)) {
      errors.push(`workstreams[${index}].role is reserved: ${workstream.role}`);
    } else if (roles.has(workstream.role)) {
      errors.push(`duplicate workstream role: ${workstream.role}`);
    } else {
      roles.add(workstream.role);
    }
    if (workstream.agent !== undefined) {
      if (typeof workstream.agent !== "string" || !workstream.agent.trim()) {
        errors.push(`workstreams[${index}].agent must be a non-empty string`);
      } else if (reservedRoles.has(workstream.agent)) {
        errors.push(`workstreams[${index}].agent is reserved: ${workstream.agent}`);
      } else if (agents.has(workstream.agent)) {
        errors.push(`duplicate workstream agent: ${workstream.agent}`);
      } else {
        agents.add(workstream.agent);
      }
    }
    if (typeof workstream.title !== "string" || !workstream.title.trim()) {
      errors.push(`workstreams[${index}].title is required`);
    }
    if (typeof workstream.deliverable !== "string" || !workstream.deliverable.trim()) {
      errors.push(`workstreams[${index}].deliverable is required`);
    }
    if (!Array.isArray(workstream.files) || workstream.files.length === 0) {
      errors.push(`workstreams[${index}].files must be non-empty`);
    }
    if (
      !Array.isArray(workstream.acceptance) ||
      workstream.acceptance.length === 0
    ) {
      errors.push(`workstreams[${index}].acceptance must be non-empty`);
    }
  }
  return errors;
}
