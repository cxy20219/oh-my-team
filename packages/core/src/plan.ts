import type { TeamPlan } from "./types.js";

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
  for (const [index, workstream] of value.workstreams.entries()) {
    if (!workstream || typeof workstream !== "object") {
      errors.push(`workstreams[${index}] must be an object`);
      continue;
    }
    if (typeof workstream.role !== "string" || !workstream.role.trim()) {
      errors.push(`workstreams[${index}].role is required`);
    } else if (roles.has(workstream.role)) {
      errors.push(`duplicate workstream role: ${workstream.role}`);
    } else {
      roles.add(workstream.role);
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
