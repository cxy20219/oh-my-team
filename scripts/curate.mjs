#!/usr/bin/env node
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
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
    await stat(path);
    return true;
  } catch {
    return false;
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

async function roles() {
  try {
    const entries = await readdir(join(root, ".oh-my-team", "agents"), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function readEvents(role) {
  const path = join(root, ".oh-my-team", "agents", role, "learning", "usage.jsonl");
  try {
    const text = await readFile(path, "utf8");
    const events = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // ignore torn line
      }
    }
    return events;
  } catch {
    return [];
  }
}

const activity = await latestActivity();
if (activity > 0 && Date.now() - activity > STALE) {
  const frozen = { root, frozen: true, reason: "project idle for more than 30 days", archived: [] };
  if (asJson) process.stdout.write(JSON.stringify(frozen, null, 2) + "\n");
  else process.stdout.write("curator: frozen (project idle >30d); no changes\n");
  process.exit(0);
}

const archived = [];
const regressions = [];
for (const role of await roles()) {
  const skillsPath = join(root, ".oh-my-team", "agents", role, "skills.json");
  let index;
  try {
    index = JSON.parse(await readFile(skillsPath, "utf8"));
  } catch {
    continue;
  }
  if (!Array.isArray(index.skills)) continue;

  const stats = new Map();
  for (const event of await readEvents(role)) {
    if (typeof event.id !== "string" || typeof event.at !== "string") continue;
    const item = stats.get(event.id) ?? {
      success: 0,
      failure: 0,
      helpful: 0,
      harmful: 0,
      last: null,
    };
    if (event.event === "success") item.success += 1;
    if (event.event === "failure") item.failure += 1;
    if (event.event === "read" || event.event === "promote") {
      // reads/promotions still count as recent use
    }
    if (event.event === "helpful") item.helpful += 1;
    if (event.event === "harmful") item.harmful += 1;
    if (!item.last || event.at > item.last) item.last = event.at;
    stats.set(event.id, item);
  }

  const keep = [];
  for (const skill of index.skills) {
    if (!skill || typeof skill.id !== "string") continue;
    if (skill.pinned === true || skill.id.startsWith("core-")) {
      keep.push(skill);
      continue;
    }
    const item = stats.get(skill.id) ?? {
      success: 0,
      failure: 0,
      helpful: 0,
      harmful: 0,
      last: null,
    };
    const last = item.last;
    const stale = !last || Date.now() - Date.parse(last) > STALE;
    const failing =
      item.failure >= 3 && (item.success === 0 || item.failure > item.success);
    const harmful = item.harmful >= 2;
    const regression = item.failure >= 2 || item.harmful >= 1;
    if (regression) {
      regressions.push({
        role,
        id: skill.id,
        failure: item.failure,
        harmful: item.harmful,
        reason: "repeated failures/harmful feedback: add packages/opencode/test/regressions/<role>-<id>.test.ts",
      });
      if (!dryRun) {
        await appendFile(
          join(root, ".oh-my-team", "agents", role, "learning", "regression.jsonl"),
          JSON.stringify({
            version: 1,
            at: new Date().toISOString(),
            role,
            id: skill.id,
            failure: item.failure,
            harmful: item.harmful,
            action: "needs-regression",
            test: "packages/opencode/test/regressions/" + role + "-" + skill.id + ".test.ts",
          }) + "\n",
        );
      }
    }
    if (!stale && !failing && !harmful) {
      keep.push(skill);
      continue;
    }
    const reason = harmful ? "harmful" : failing ? "failure-rate" : "stale";
    archived.push({ role, id: skill.id, last, reason });
    if (dryRun) {
      keep.push(skill);
      continue;
    }
    const from = join(root, ".oh-my-team", "agents", role, "skills", skill.id);
    const to = join(root, ".oh-my-team", "agents", role, "archive", "skills", skill.id);
    if (await exists(from)) {
      await mkdir(join(root, ".oh-my-team", "agents", role, "archive", "skills"), { recursive: true });
      try {
        await rename(from, to);
      } catch (error) {
        if (error.code === "ENOTEMPTY" || error.code === "EEXIST") {
          await rename(from, to + "-" + Date.now());
        } else {
          throw error;
        }
      }
    }
    await appendFile(
      join(root, ".oh-my-team", "agents", role, "learning", "curator.jsonl"),
      JSON.stringify({ version: 1, at: new Date().toISOString(), role, id: skill.id, action: "archive", reason }) + "\n",
    );
  }

  if (!dryRun && keep.length !== index.skills.length) {
    const next = { ...index, skills: keep };
    await writeFile(skillsPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  }
}

const result = { root, frozen: false, dryRun, archived, regressions };
if (asJson) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
else {
  process.stdout.write(
    "curator: " + (dryRun ? "dry-run" : "applied") +
      "; archived=" + archived.length +
      "; regressions=" + regressions.length + "\n",
  );
  for (const item of archived) {
    process.stdout.write("- archive " + item.role + "/" + item.id + " reason=" + item.reason + "\n");
  }
  for (const item of regressions) {
    process.stdout.write("- regression " + item.role + "/" + item.id + " failure=" + item.failure + " harmful=" + item.harmful + "\n");
  }
}
