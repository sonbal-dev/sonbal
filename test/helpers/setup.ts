import { afterAll } from "vitest";
import { removeTmpDirs } from "./tmp-dir.js";

// Registered first, so with vitest's default "stack" order for after-hooks it runs after the file's own afterAll hooks.
afterAll(removeTmpDirs);
