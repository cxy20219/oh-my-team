import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/.oh-my-team/**",
      "**/.opencode-team/**",
    ],
  },
});
