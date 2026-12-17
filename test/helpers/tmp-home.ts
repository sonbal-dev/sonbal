import { BRAND } from "../../src/brand.js";
import { ensureDirs, paths, type Paths } from "../../src/core/paths.js";
import { tmpDir } from "./tmp-dir.js";

/** A fresh temporary home folder with every sub-folder created. */
export function tmpHome(): Paths {
  const p = paths(tmpDir(`${BRAND.cli}-test-`));
  ensureDirs(p);
  return p;
}
