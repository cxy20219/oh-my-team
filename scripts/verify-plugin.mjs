#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

let failed = false;

function check(name, fn) {
  try {
    const detail = fn();
    console.log(`PASS ${name}${detail ? `: ${detail}` : ""}`);
  } catch (error) {
    failed = true;
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

function run(command, args) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

check("opencode CLI", () => run("opencode", ["--version"]));
check("plugin registered", () => {
  const output = run("opencode", ["plugin", "list"]);
  if (!output.includes("oh-my-team")) throw new Error("oh-my-team not listed");
  return output.split("\n")[1] ?? "listed";
});
check("service", () => run("opencode", ["service", "status"]));
check("global config entry", () => {
  const path = join(homedir(), ".config", "opencode", "opencode.jsonc");
  const text = readFileSync(path, "utf8");
  if (!text.includes("oh-my-team-plugin")) throw new Error("no oh-my-team plugin entry");
  return "present";
});
check("recent plugin load", () => {
  const path = join(homedir(), ".local", "share", "opencode", "log", "opencode.log");
  if (!existsSync(path)) return "no log";
  const lines = readFileSync(path, "utf8").split("\n").slice(-2000);
  const bad = lines.filter(
    (line) =>
      line.includes("failed to load plugin") ||
      line.includes("plugins did not finish activating"),
  );
  if (bad.length > 0) throw new Error(`${bad.length} recent load failures`);
  return "no failures in last 2000 lines";
});

if (failed) process.exitCode = 1;
