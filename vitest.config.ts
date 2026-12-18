import { defineConfig } from "vitest/config";

// Test files that start a real Chrome. Run together, many of them at once starve each other (timeouts, extra windows),
// so they run first as a group of their own with four workers; everything else follows with the full worker count.
const REAL_BROWSER = [
  "test/mcp/browser-open.test.ts",
  "test/web/browser/renderer*.test.ts",
  "test/web/browser/session.test.ts",
  "test/web/control/editor.test.ts",
  "test/web/control/pipe-backend.test.ts",
  "test/web/control/run-child.test.ts",
  "test/web/control/run-helpers.test.ts",
  "test/web/control/run-host.test.ts",
];
const EXCLUDE = ["test/e2e/**", "node_modules/**"];

export default defineConfig({
  test: {
    testTimeout: 20000,
    setupFiles: ["test/helpers/setup.ts"],
    projects: [
      { extends: true, test: { name: "browser", include: REAL_BROWSER, exclude: EXCLUDE, maxWorkers: 4, sequence: { groupOrder: 0 } } },
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"], exclude: [...EXCLUDE, ...REAL_BROWSER], sequence: { groupOrder: 1 } } },
    ],
  },
});
