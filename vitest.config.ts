import { defineConfig } from "vitest/config";

// Test files that start a real Chrome. Run together, many of them at once starve each other (timeouts, extra windows),
// so they run first as a group of their own with eight workers; everything else follows with the full worker count.
const REAL_BROWSER = [
  "test/admin/allow-page.test.ts",
  "test/admin/filter-page.test.ts",
  "test/filter/press-in-page.test.ts",
  "test/filter/shot-mask.test.ts",
  "test/mcp/browser-open.test.ts",
  "test/web/browser/renderer*.test.ts",
  "test/web/browser/session.test.ts",
  "test/web/control/editor.test.ts",
  "test/web/control/page-text.test.ts",
  "test/web/control/pipe-backend.test.ts",
  "test/web/control/run-child.test.ts",
  "test/web/control/run-helpers.test.ts",
  "test/web/control/run-host.test.ts",
  "test/web/control/site-fetch-page.test.ts",
];
const EXCLUDE = ["test/e2e/**", "node_modules/**"];

export default defineConfig({
  test: {
    testTimeout: 20000,
    setupFiles: ["test/helpers/setup.ts"],
    env: { SONBAL_TEST_NO_FSYNC: "1" },   // see src/core/durable.ts; the end-to-end tests write as the product does
    projects: [
      { extends: true, test: { name: "browser", include: REAL_BROWSER, exclude: EXCLUDE, maxWorkers: 8, sequence: { groupOrder: 0 } } },
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"], exclude: [...EXCLUDE, ...REAL_BROWSER], sequence: { groupOrder: 1 } } },
    ],
  },
});
