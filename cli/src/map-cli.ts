import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readHistoryMap } from "./history-map.js";
import { writeMapSite } from "./map-site.js";
import { TailsInputError } from "./model.js";
import { serveAndOpen } from "./serve-open.js";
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

/** A file in the new site folder, which this run created, so nothing in it can be a planted link. */
function writeNew(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content, { flag: "wx" });
}

/**
 * F3: move the new site folder into place. Whatever is at `site` is moved aside or unlinked, never
 * followed, and a link inside an old site is removed, not written through.
 */
function replaceDirectory(staging: string, site: string): void {
  const existing = lstatSync(site, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) unlinkSync(site);
  if (!existing?.isDirectory()) return renameSync(staging, site);
  const old = `${staging}.old`;
  renameSync(site, old);
  try {
    renameSync(staging, site);
  } catch (e) {
    renameSync(old, site);
    throw e;
  }
  rmSync(old, { recursive: true, force: true });
}

export interface MapOptions {
  readonly ref?: string;
  readonly limit?: string;
  readonly out?: string;
  readonly home: string;
  /** Serve the site after writing it (the default), then open it in a browser unless `open` is false. */
  readonly serve?: boolean;
  readonly open?: boolean;
  readonly port?: number;
}

/** Writes map.json and site/. With `serve: false` it finishes at once; otherwise it serves the site, like `tails feature`. */
export function mapCommand(root: string, options: MapOptions): number | Promise<number> {
  const rawLimit = options.limit ?? "30";
  if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 1000) {
    throw new TailsInputError(`--limit must be an integer from 1 to 1000, got "${rawLimit}"`);
  }
  const map = readHistoryMap(root, { ref: options.ref, limit: Number(rawLimit) });
  const digest = createHash("sha256").update(map.repository).digest("hex").slice(0, 8);
  const out = resolve(options.out ?? join(options.home, "maps", `${basename(map.repository)}-${digest}`));
  const file = join(out, "map.json");
  const site = join(out, "site");
  let writing = "map.json";
  try {
    for (const path of [out, file, site]) {
      const rel = relative(map.repository, physicalPath(path));
      if (rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
        throw new TailsInputError(`${path}: map output must be outside repository ${map.repository}`);
      }
    }
    mkdirSync(out, { recursive: true });
    // The site is built in a new folder and moved into place, so a failed run leaves the old one.
    writing = "site/";
    const staging = join(out, `.site.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    mkdirSync(staging);
    try {
      writeMapSite(map, (path, content) => writeNew(join(staging, path), content));
      writing = "map.json";
      writeFresh(file, toJson(map));
      writing = "site/";
      replaceDirectory(staging, site);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } catch (e) {
    if (e instanceof TailsInputError) throw e;
    // F9: name the output folder rather than print a stack trace.
    throw new TailsInputError(`${out}: cannot write ${writing} there (${(e as Error).message}); choose another --out`);
  }
  console.log(file);
  console.log(join(site, "index.html"));
  if (options.serve === false) return 0;
  return serveAndOpen(site, options.port ?? 4173, options.open ?? true, "tails map").then(() => 0);
}
