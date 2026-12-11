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
for (const role of await roles()) {
  const skillsPath = join(root, ".oh-my-team", "agents", role, "skills.json");
  let index;
  try {
    index = JSON.parse(await readFile(skillsPath, "utf8"));
  } catch {
    continue;
  }
  if (!Array.isArray(index.skills)) continue;

  const lastUse = new Map();
  for (const event of await readEvents(role)) {
    if (typeof event.id !== "string" || typeof event.at !== "string") continue;
    const current = lastUse.get(event.id);
    if (!current || event.at > current) lastUse.set(event.id, event.at);
  }

  const keep = [];
  for (const skill of index.skills) {
    if (!skill || typeof skill.id !== "string") continue;
    if (skill.pinned === true || skill.id.startsWith("core-")) {
      keep.push(skill);
      continue;
    }
    const last = lastUse.get(skill.id) ?? null;
    const stale = !last || Date.now() - Date.parse(last) > STALE;
    if (!stale) {
      keep.push(skill);
      continue;
    }
    archived.push({ role, id: skill.id, last });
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
      JSON.stringify({ version: 1, at: new Date().toISOString(), role, id: skill.id, action: "archive" }) + "\n",
    );
  }

  if (!dryRun && keep.length !== index.skills.length) {
    const next = { ...index, skills: keep };
    await writeFile(skillsPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  }
}

const result = { root, frozen: false, dryRun, archived };
if (asJson) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
else {
  process.stdout.write("curator: " + (dryRun ? "dry-run" : "applied") + "; archived=" + archived.length + "\n");
  for (const item of archived) {
    process.stdout.write("- " + item.role + "/" + item.id + " last=" + (item.last ?? "never") + "\n");
  }
}
