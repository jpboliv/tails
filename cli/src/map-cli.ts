import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readHistoryMap } from "./history-map.js";
import { TailsInputError } from "./model.js";
import { toJson } from "./util.js";

/** Resolve existing ancestors too: an output symlink must not lead back into the repo. */
function physicalPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  return join(physicalPath(dirname(path)), basename(path));
}

export function mapCommand(root: string, options: { ref?: string; limit?: string; out?: string; home: string }): void {
  const rawLimit = options.limit ?? "30";
  if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 1000) {
    throw new TailsInputError(`--limit must be an integer from 1 to 1000, got "${rawLimit}"`);
  }
  const map = readHistoryMap(root, { ref: options.ref, limit: Number(rawLimit) });
  const digest = createHash("sha256").update(map.repository).digest("hex").slice(0, 8);
  const out = resolve(options.out ?? join(options.home, "maps", `${basename(map.repository)}-${digest}`));
  const file = join(out, "map.json");
  for (const path of [out, file]) {
    const rel = relative(map.repository, physicalPath(path));
    if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      throw new TailsInputError(`${path}: map output must be outside repository ${map.repository}`);
    }
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(file, toJson(map));
  console.log(file);
}
