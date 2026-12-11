#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();

const rules = [
  {
    name: "runtime prompt must not call harness-evolver",
    prefixes: [".oh-my-team/agents"],
    pattern: /harness-evolver/,
    hint: "remove harness-evolver from runtime prompts",
  },
  {
    name: "runtime prompt must not require AGENTS.md",
    prefixes: [".oh-my-team/agents"],
    pattern: /\bAGENTS\.md\b/,
    hint: "remove AGENTS.md instruction from runtime prompts",
  },
  {
    name: "plugin code must not reference harness-evolver",
    prefixes: ["packages"],
    pattern: /harness-evolver/,
    hint: "keep harness-evolver out of plugin code",
  },
  {
    name: "scripts must not assert .opencode/agents files",
    prefixes: ["scripts"],
    pattern: /\.opencode[\\/]agents/,
    hint: "agents are registered at runtime; assert session.agent instead",
  },
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (path.includes(join(".oh-my-team", "worktrees"))) continue;
      walk(path, out);
    } else {
      out.push(path);
    }
  }
  return out;
}

const files = walk(root).filter((file) => {
  if (!/\.(ts|tsx|js|mjs|md)$/.test(file)) return false;
  // The lint script itself contains the rule patterns.
  if (file.endsWith("/scripts/lint.mjs")) return false;
  if (file.includes("/docs/archive/") || file.includes("/docs/audits/")) return false;
  if (file.includes("/memory.md") || file.includes("/skills/") || file.includes("/learning/")) {
    return false;
  }
  return true;
});

let failures = 0;
for (const rule of rules) {
  for (const file of files) {
    const rel = relative(root, file);
    if (!rule.prefixes.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) {
      continue;
    }
    const text = readFileSync(file, "utf8");
    if (rule.pattern.test(text)) {
      failures += 1;
      console.error(`FAIL ${rule.name}: ${rel} (${rule.hint})`);
    }
  }
}

// A needs-regression entry must have a matching runnable test. The curator
// writes this file; lint fails until the test role adds the regression.
for (const file of walk(root).filter((path) => path.endsWith("/learning/regression.jsonl"))) {
  const rel = relative(root, file);
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.action !== "needs-regression") continue;
    const expected = `packages/opencode/test/regressions/${entry.role}-${entry.id}.test.ts`;
    if (!existsSync(join(root, expected))) {
      failures += 1;
      console.error(`FAIL needs-regression ${rel}: missing ${expected}`);
    }
  }
}

if (failures > 0) {
  process.exitCode = 1;
} else {
  console.log(`lint: ok (${rules.length} rules, ${files.length} files)`);
}
