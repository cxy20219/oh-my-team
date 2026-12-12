import { afterEach } from "vitest";
import { clearCompletionTimersForTests } from "../src/completion.js";
import { clearLiveTools } from "../src/live-tools.js";
import { flushLogs } from "../src/logger.js";

afterEach(async () => {
  await flushLogs();
  clearCompletionTimersForTests();
  clearLiveTools();
});
