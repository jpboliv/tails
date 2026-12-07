import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readHistoryMap } from "./history-map.js";
import { TailsInputError } from "./model.js";
import { toJson } from "./util.js";

/** Resolve existing ancestors too: an output symlink must not lead back into the repo. */
function physicalPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  // F9: a dangling link has no real path, and writing through it could land anywhere.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new TailsInputError(`${path} is a symbolic link to a missing path, and tails map does not follow it; remove the link or choose another --out`);
  }
  return join(physicalPath(dirname(path)), basename(path));
}

/**
 * F3: write a new file beside `file`, then rename it over `file`. The rename replaces whatever
 * entry is there, so a link planted at `file` is never followed or written through.
 */
function writeFresh(file: string, content: string): void {
  const temporary = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(temporary, "wx");
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (e) {
    rmSync(temporary, { force: true });
    throw e;
  }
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
  try {
    for (const path of [out, file]) {
      const rel = relative(map.repository, physicalPath(path));
      if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
        throw new TailsInputError(`${path}: map output must be outside repository ${map.repository}`);
      }
    }
    mkdirSync(out, { recursive: true });
    writeFresh(file, toJson(map));
  } catch (e) {
    if (e instanceof TailsInputError) throw e;
    // F9: name the output folder rather than print a stack trace.
    throw new TailsInputError(`${out}: cannot write map.json there (${(e as Error).message}); choose another --out`);
  }
  console.log(file);
}
