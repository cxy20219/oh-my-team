import { afterEach } from "vitest";
import { clearCompletionTimersForTests } from "../src/completion.js";
import { clearLiveTools } from "../src/live-tools.js";

afterEach(() => {
  clearCompletionTimersForTests();
  clearLiveTools();
});
