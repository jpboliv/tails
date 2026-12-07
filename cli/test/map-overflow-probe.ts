// Runs in a separate, heap-limited Node process so a regression cannot exhaust the test runner.
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { readHistoryMap } from "../src/history-map.js";
import { writeMapSite } from "../src/map-site.js";

const original = childProcess.execFileSync, overflows: { paths: string[]; maxBuffer: number }[] = [];
let nodeStarts = 0;
const trace = (command: string, args: string[], options: { maxBuffer: number }) => {
  if (command === process.execPath) nodeStarts++;
  try { return Reflect.apply(original, childProcess, [command, args, options]); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOBUFS") {
      overflows.push({ paths: args.slice(args.indexOf("--") + 1), maxBuffer: options.maxBuffer });
    }
    throw e;
  }
};
childProcess.execFileSync = trace as typeof original;
syncBuiltinESMExports();

const map = readHistoryMap(process.argv[2]!, { limit: 1 });
const hash = createHash("sha256"), labels: Record<string, number> = {};
writeMapSite(map, (path, content) => {
  if (!path.startsWith("hunks/")) return;
  const label = JSON.parse(content).diff;
  labels[label] = (labels[label] ?? 0) + 1;
  hash.update(path.replace(map.head, "HEAD")).update("\0")
    .update(content.replace(map.head, "HEAD").replace('"diff":"commit-too-large"', '"diff":"too-large"')).update("\0");
});
console.log(JSON.stringify({ overflows, nodeStarts, labels, digest: hash.digest("hex"), peakMiB: Math.round(process.resourceUsage().maxRSS / 1024) }));
