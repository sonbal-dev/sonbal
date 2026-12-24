import { defineConfig } from "vitest/config";

// Each file starts its own daemon and browser in a home and on ports of its own, so files run side by side; the few tests
// that need the window in front take turns (test/e2e/front.ts). The file of real typing and clicking (with
// SONBAL_E2E_DESKTOP=1 also of the clipboard) has the computer to itself, after the others.
const ALONE = ["test/e2e/browser-input.test.ts"];

export default defineConfig({
  test: {
    testTimeout: 60000,
    setupFiles: ["test/helpers/setup.ts"],
    projects: [
      { extends: true, test: { name: "e2e", include: ["test/e2e/**/*.test.ts"], exclude: [...ALONE, "node_modules/**"], maxWorkers: 8, sequence: { groupOrder: 0 } } },
      { extends: true, test: { name: "e2e-input", include: ALONE, sequence: { groupOrder: 1 } } },
    ],
  },
});
