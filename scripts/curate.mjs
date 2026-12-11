#!/usr/bin/env node
import { lstat, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const DAY = 86400000;
const STALE = 30 * DAY;
const args = process.argv.slice(2);
const rootFlag = args.indexOf("--root");
const root = resolve(rootFlag >= 0 ? args[rootFlag + 1] : process.cwd());
const dryRun = args.includes("--dry-run");
const asJson = args.includes("--json");

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function projectRoot() {
  const marker = join(root, ".oh-my-team");
  let info;
  try {
    info = await lstat(marker);
  } catch {
    throw new Error(`refusing to curate ${root}: ${marker} is missing`);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`refusing to curate ${root}: ${marker} is not a directory`);
  }
}

async function latestActivity() {
  const candidates = [
    join(root, ".oh-my-team", "state.json"),
    join(root, ".oh-my-team", "plan.json"),
    join(root, ".oh-my-team", "memory", "team.md"),
  ];
  try {
    const agents = await readdir(join(root, ".oh-my-team", "agents"), { withFileTypes: true });
    for (const agent of agents) {
      if (!agent.isDirectory()) continue;
      candidates.push(join(root, ".oh-my-team", "agents", agent.name, "memory.md"));
      const usage = join(root, ".oh-my-team", "agents", agent.name, "learning", "usage.jsonl");
      if (await exists(usage)) candidates.push(usage);
    }
  } catch {
    // no agents directory
  }
  let latest = 0;
  for (const path of candidates) {
    try {
      const info = await stat(path);
      if (info.mtimeMs > latest) latest = info.mtimeMs;
    } catch {
      // skip missing
    }
  }
  return latest;
}

try {
  await projectRoot();
  const activity = await latestActivity();
  if (activity > 0 && Date.now() - activity > STALE) {
    const frozen = { root, frozen: true, reason: "project idle for more than 30 days", archived: [] };
    if (asJson) process.stdout.write(JSON.stringify(frozen, null, 2) + "\n");
    else process.stdout.write("curator: frozen (project idle >30d); no changes\n");
    process.exit(0);
  }

  // The plugin is the single owner of curation decisions and archive safety.
  // The CLI only supplies project-level freeze/dry-run/reporting.
  const module = await import(
    new URL("../packages/opencode/dist/learning-curate.js", import.meta.url).href
  ).catch((error) => {
    throw new Error(
      `cannot load the curator implementation from packages/opencode/dist; run \`pnpm build\` first (${String(error)})`,
    );
  });
  const result = await module.curateLearning(root, Date.now(), { dryRun });
  const output = {
    root,
    frozen: false,
    dryRun,
    archived: result.archived,
    regressions: result.regressions,
  };
  if (asJson) {
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  } else {
    process.stdout.write(
      "curator: " + (dryRun ? "dry-run" : "applied") +
        "; archived=" + result.archived.length +
        "; regressions=" + result.regressions.length + "\n",
    );
    for (const item of result.archived) {
      process.stdout.write("- archive " + item.role + "/" + item.id + " reason=" + item.reason + "\n");
    }
    for (const item of result.regressions) {
      process.stdout.write(
        "- regression " + item.role + "/" + item.id +
          " failure=" + item.failure + " harmful=" + item.harmful + "\n",
      );
    }
  }
} catch (error) {
  process.stderr.write(`[oh-my-team] curator failed: ${error instanceof Error ? error.message : error}\n`);
  process.exitCode = 1;
}
