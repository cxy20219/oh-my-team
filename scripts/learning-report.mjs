#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const rootFlag = args.indexOf("--root");
const root = resolve(rootFlag >= 0 ? args[rootFlag + 1] : process.cwd());
const asJson = args.includes("--json");

async function roles() {
  try {
    const entries = await readdir(join(root, ".oh-my-team", "agents"), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

async function events(role) {
  const path = join(root, ".oh-my-team", "agents", role, "learning", "usage.jsonl");
  try {
    const text = await readFile(path, "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return undefined;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

const report = [];
for (const role of await roles()) {
  const list = await events(role);
  const bySkill = new Map();
  for (const event of list) {
    if (typeof event.id !== "string") continue;
    const item = bySkill.get(event.id) ?? {
      id: event.id,
      read: 0,
      promote: 0,
      success: 0,
      failure: 0,
      helpful: 0,
      harmful: 0,
      lastAt: null,
    };
    item[event.event] = (item[event.event] ?? 0) + 1;
    if (!item.lastAt || event.at > item.lastAt) item.lastAt = event.at;
    bySkill.set(event.id, item);
  }
  report.push({ role, events: list.length, skills: [...bySkill.values()].sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt))) });
}

if (asJson) {
  process.stdout.write(`${JSON.stringify({ root, report }, null, 2)}\n`);
} else {
  console.log(`# Learning usage\n\nRoot: \`${root}\`\n`);
  for (const item of report) {
    console.log(`## ${item.role} (${item.events} events)`);
    if (item.skills.length === 0) {
      console.log("(no skill usage)");
      continue;
    }
    for (const skill of item.skills) {
      console.log(
        `- ${skill.id}: read=${skill.read} promote=${skill.promote} success=${skill.success} failure=${skill.failure} helpful=${skill.helpful} harmful=${skill.harmful} last=${skill.lastAt ?? "-"}`,
      );
    }
  }
}
