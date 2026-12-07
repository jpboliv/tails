// The `tails map` site: a commit timeline beside a stable directory tree of the range, each changed
// file's hunks as a JSON file that the page fetches when the file is selected, and the first
// parent's version of each modified, renamed or deleted file as a page with line anchors.
//
// Repository text is untrusted: paths, subjects, author names and file content. Server-side HTML
// escapes it with esc() inside double-quoted attributes. The data embedded for the page script
// escapes "<", so it cannot close its script element, and the page script writes text with
// textContent only. Plain HTML, CSS and JavaScript: no network, no dependency.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { pathText, readCommitPatch, type ChangeStatus, type FileHunk, type FilePatch, type HistoryMap, type MapChange, type MapCommit } from "./history-map.js";
import { esc, page, rel } from "./html.js";
import { TailsInputError } from "./model.js";
import { plural } from "./util.js";

/** The largest earlier version of a file that gets a source page. */
export const SOURCE_LIMIT = 512 << 10;
/** The largest file diff that the page shows line by line. */
export const DIFF_LIMIT = 1 << 20;
const EMPTY_BLOBS = new Set(["sha1", "sha256"].map((algorithm) => createHash(algorithm).update("blob 0\0").digest("hex")));

/** Runs Git in the mapped repository and returns its output. */
export type GitRunner = (args: string[], options?: { input?: Buffer; maxBuffer?: number }) => Buffer;

export interface MapSiteOptions {
  readonly readPatch?: (sha: string) => Map<string, FilePatch>;
  /** Runs Git for the earlier versions of changed files. */
  readonly git?: GitRunner;
}

/**
 * One changed file of one commit, as `hunks/<commit>/<change index>.json`. `diff` says what the page
 * shows: the hunks, binary metadata, or "diff too large" for a file diff above DIFF_LIMIT
 * ("too-large") or a commit patch above the reader's 64 MiB buffer ("commit-too-large").
 */
export interface HunkFile {
  schema: "tails.map-hunks/1";
  commit: string;
  change: number;
  path: string;
  oldPath?: string;
  status: ChangeStatus;
  binary: boolean;
  added?: number;
  deleted?: number;
  diff: "text" | "binary" | "too-large" | "commit-too-large";
  hunks?: FileHunk[];
  /** The site path of the first parent's version of the file, when the site has one. */
  source?: string;
}

export const hunkPath = (sha: string, index: number): string => `hunks/${sha}/${index}.json`;
export const sourcePath = (sha: string, index: number): string => `src/${sha}/${index}.html`;

/** A change whose file existed at the first parent, as text: its removed lines link there. */
export function hasSource(c: MapCommit, ch: MapChange, patch?: FilePatch): boolean {
  if (!c.parents.length || c.firstParentMissing || ch.binary || ch.status === "added") return false;
  if (ch.status !== "copied" && ch.status !== "type-changed") return true;
  // Git emits a full removal and addition for a type change, even if its numstat is 0/0.
  if (patch && ch.status === "type-changed" && !patch.hunks) return patch.oldMode === "160000" || !EMPTY_BLOBS.has(patch.oldBlob);
  return patch?.hunks ? patch.hunks.some((h) => h.lines.some((l) => l.kind === "deleted")) : (ch.deleted ?? 0) > 0;
}

const NUL = 0x00, NEWLINE = 0x0a;
const UNESCAPE: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 0x22, "\\": 0x5c };

/** The bytes of a path as map.json writes it: the inverse of the Git-style quoting in history-map.ts (F6). */
export function pathBytes(text: string): Buffer {
  if (text.length < 2 || text[0] !== '"' || !text.endsWith('"')) return Buffer.from(text, "utf8");
  const bytes: number[] = [];
  for (let i = 1; i < text.length - 1; i++) {
    const ch = text[i]!;
    if (ch !== "\\") { bytes.push(ch.charCodeAt(0)); continue; }
    const next = text[++i]!;
    if (next >= "0" && next <= "7") { bytes.push(parseInt(text.slice(i, i + 3), 8)); i += 2; }
    else bytes.push(UNESCAPE[next] ?? next.charCodeAt(0));
  }
  return Buffer.from(bytes);
}

/** Git in `repository`. As for the map, Git never fetches a missing object or asks for credentials. */
export function gitIn(repository: string): GitRunner {
  return (args, options = {}) => {
    try {
      return execFileSync("git", ["-C", repository, ...args], {
        input: options.input ?? Buffer.alloc(0), stdio: ["pipe", "pipe", "pipe"], maxBuffer: options.maxBuffer ?? 64 << 20,
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
      });
    } catch (e) {
      const stderr = (e as { stderr?: Buffer }).stderr?.toString("utf8").trim() || String(e);
      throw Object.assign(new TailsInputError(`${repository}: git ${args[0]} failed: ${stderr}`), { stderr });
    }
  };
}

function hunkFile(c: MapCommit, ch: MapChange, i: number, patch: FilePatch): HunkFile {
  const file: HunkFile = {
    schema: "tails.map-hunks/1", commit: c.sha, change: i, path: ch.path, ...(ch.oldPath === undefined ? {} : { oldPath: ch.oldPath }),
    status: ch.status, binary: ch.binary, ...(ch.binary ? {} : { added: ch.added, deleted: ch.deleted }),
    ...(hasSource(c, ch, patch) ? { source: sourcePath(c.sha, i) } : {}), diff: "text",
  };
  if (ch.binary) return { ...file, diff: "binary" };
  if (!patch.hunks) return { ...file, diff: "commit-too-large" };
  return patch.bytes > DIFF_LIMIT ? { ...file, diff: "too-large" } : { ...file, hunks: patch.hunks };
}

type ObjectInfo = { oid: string; type: string; size: number };
type Version =
  | { kind: "text"; text: string }
  | { kind: "too-large"; size: number }
  | { kind: "missing" }
  | { kind: "not-file"; type: string };

const joinWith = (parts: readonly Buffer[], byte: number): Buffer => Buffer.concat(parts.flatMap((p) => [p, Buffer.from([byte])]));

/** Split terminated records; the last terminator leaves no empty record. */
function records(output: Buffer, term: number): string[] {
  const out: string[] = [];
  let start = 0;
  for (let end = output.indexOf(term); end !== -1; end = output.indexOf(term, start)) {
    out.push(output.subarray(start, end).toString("utf8"));
    start = end + 1;
  }
  return out;
}

/**
 * The raw diff supplies full object IDs on every Git version. Both batch delimiters can carry them.
 */
function lookUp(git: GitRunner, names: readonly Buffer[]): (ObjectInfo | null)[] {
  if (!names.length) return [];
  let term = NUL;
  let output: Buffer;
  try {
    output = git(["cat-file", "--batch-check", "-Z"], { input: joinWith(names, NUL) });
  } catch (e) {
    if (!/unknown switch|usage: git cat-file/.test((e as { stderr?: string }).stderr ?? "")) throw e;
    term = NEWLINE;
    output = git(["cat-file", "--batch-check"], { input: joinWith(names, NEWLINE) });
  }
  const answers = records(output, term);
  if (answers.length !== names.length) throw new TailsInputError("git cat-file: one answer per file version expected");
  return answers.map((answer) => {
    const m = /^([0-9a-f]{40,64}) (\S+) (\d+)$/.exec(answer);
    return m ? { oid: m[1]!, type: m[2]!, size: Number(m[3]) } : null;
  });
}

/** The content of each blob, from one process. */
function readBlobs(git: GitRunner, objects: readonly ObjectInfo[]): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  if (!objects.length) return blobs;
  const maxBuffer = objects.reduce((sum, o) => sum + o.size + o.oid.length + 32, 1024);
  const output = git(["cat-file", "--batch"], { input: joinWith(objects.map((o) => Buffer.from(o.oid)), NEWLINE), maxBuffer });
  let pos = 0;
  for (const o of objects) {
    const end = output.indexOf(NEWLINE, pos);
    const header = end < 0 ? "" : output.subarray(pos, end).toString();
    if (header !== `${o.oid} blob ${o.size}`) throw new TailsInputError(`git cat-file: unexpected answer for ${o.oid}`);
    blobs.set(o.oid, output.subarray(end + 1, end + 1 + o.size));
    pos = end + 1 + o.size + 1;
  }
  return blobs;
}

/** Each named file version: its text, or why the site does not show it. */
function readVersions(git: GitRunner, ids: readonly string[]): Map<string, Version> {
  const objects = lookUp(git, ids.map((id) => Buffer.from(id)));
  const small = new Map<string, ObjectInfo>();
  for (const o of objects) if (o?.type === "blob" && o.size <= SOURCE_LIMIT) small.set(o.oid, o);
  const blobs = readBlobs(git, [...small.values()]);
  const versions = objects.map((o): Version => {
    if (!o) return { kind: "missing" };
    if (o.type !== "blob") return { kind: "not-file", type: o.type };
    if (o.size > SOURCE_LIMIT) return { kind: "too-large", size: o.size };
    return { kind: "text", text: blobs.get(o.oid)!.toString("utf8") };
  });
  return new Map(ids.map((id, i) => [id, versions[i]!]));
}

/** The report's page shell, with the map's navigation and styles. */
function mapPage(o: { path: string; title: string; source: string; body: string }): string {
  const nav = `<nav class="primary" aria-label="Map"><a href="${rel(o.path, "index.html")}"${o.path === "index.html" ? ' aria-current="page"' : ""}>Map</a></nav>`;
  return page({ ...o, section: null, navigation: nav, extraStyles: MAP_CSS });
}

/** What the map was read from, for the page header: escaped, because page() inserts it as HTML. */
const sourceLabel = (map: HistoryMap): string => `${esc(basename(map.repository))} · ${map.head.slice(0, 7)}`;

function indexHtml(map: HistoryMap): string {
  const commits = map.commits.map((c, i) => {
    const count = c.firstParentMissing ? "first parent not in this clone" : plural(c.changes.length, "change");
    return `<li><button type="button" class="commit" data-commit="${i}" aria-pressed="false">` +
      `<span class="sha">${c.sha.slice(0, 7)}</span><span class="subj">${esc(c.subject)}</span>` +
      `<span class="meta">${c.parents.length > 1 ? '<span class="merge">merge</span> ' : ""}<span class="who">${esc(c.author)}</span> · ` +
      `<time datetime="${esc(c.authorDate)}" title="${esc(c.authorDate)}">${esc(c.authorDate.slice(0, 10))}</time> · <span class="count">${count}</span></span></button></li>`;
  });
  const paths = new Set(map.files.map((file) => file.path));
  for (const c of map.commits) for (const ch of c.changes) {
    paths.add(ch.path);
    if (ch.oldPath !== undefined) paths.add(ch.oldPath);
  }
  // Plain UTF-8 paths can be split in the browser. Decode quoted components once, before display.
  const components = Object.fromEntries([...paths].filter((p) => /(?:^|\/)"/.test(p)).map((p) =>
    [p, pathBytes(p).toString("latin1").split("/").map((part) => {
      const bytes = Buffer.from(part, "latin1");
      return [isUtf8(bytes) ? bytes.toString("utf8") : "\0" + part, pathText(bytes)];
    })]));
  const data = {
    commits: map.commits.map((c) => ({ sha: c.sha, subject: c.subject, missing: c.firstParentMissing, changes: c.changes.map(({ id: _id, ...change }) => change) })),
    files: map.files,
    components,
  };
  // "<" never reaches the HTML parser, so no path or subject can close the script element.
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  const body = `<div class="map-app">
<section class="map-col map-commits" aria-labelledby="map-commits-h">
<h2 id="map-commits-h">Commits <span class="muted small">${plural(map.commits.length, "commit")}, newest first</span></h2>
<ol class="commits">
${commits.join("\n")}
</ol>
</section>
<section class="map-col map-files" aria-labelledby="map-files-h">
<h2 id="map-files-h">Files <span class="muted small" data-summary>${plural(map.files.length, "path")}</span></h2>
<ul class="ftree" data-tree></ul>
<noscript><p class="empty">The tree and the diffs need JavaScript.</p></noscript>
</section>
<section class="map-col map-diff" aria-labelledby="map-diff-h">
<h2 id="map-diff-h">Diff</h2>
<div class="dpanel" data-diff><p class="empty">Select a commit, then one of its highlighted files.</p></div>
</section>
</div>
<script type="application/json" id="map-data">${json}</script>
<script>${MAP_JS}</script>`;
  return mapPage({ path: "index.html", title: `Map of ${basename(map.repository)}`, source: sourceLabel(map), body });
}

const kib = (bytes: number): string => `${Math.ceil(bytes / 1024)} KiB`;

function sourceHtml(map: HistoryMap, c: MapCommit, ch: MapChange, index: number, version: Version): string {
  const path = sourcePath(c.sha, index);
  const file = ch.oldPath ?? ch.path;
  const parent = c.parents[0]!;
  const crumbs = `<nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="../../index.html#${c.sha}/${index}">Map</a></li><li><code>${c.sha.slice(0, 7)}</code></li><li><span aria-current="page">${esc(file)}</span></li></ol></nav>`;
  const head = `<h1 class="src-path">${esc(file)}</h1>
<p class="lede">The file before commit <code>${c.sha.slice(0, 7)}</code> ${esc(c.subject)}, at its first parent <code>${parent.slice(0, 7)}</code>.</p>`;
  let content: string;
  if (version.kind === "too-large") content = `<p class="note" data-too-large><strong>File too large.</strong> This version is ${kib(version.size)}. Tails shows files up to ${kib(SOURCE_LIMIT)}.</p>`;
  else if (version.kind === "missing") content = `<p class="note"><strong>Not available.</strong> This clone has no copy of this version.</p>`;
  else if (version.kind === "not-file") content = `<p class="note"><strong>Not a file.</strong> This path held a ${esc(version.type)} object.</p>`;
  else {
    const lines = version.text === "" ? [] : version.text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    content = lines.length
      ? `<div class="source-view">\n${lines.map((text, i) => `<div class="ln" id="L${i + 1}"><a class="n" href="#L${i + 1}" aria-label="Line ${i + 1}">${i + 1}</a><span>${esc(text) || " "}</span></div>`).join("\n")}\n</div>`
      : `<p class="empty">This version of the file is empty.</p>`;
  }
  return mapPage({ path, title: `${file} before ${c.sha.slice(0, 7)}`, source: sourceLabel(map), body: `${crumbs}\n${head}\n${content}` });
}

/** Writes the site through `emit`, one file at a time: index.html, the hunk files, then the source pages. */
export function writeMapSite(map: HistoryMap, emit: (path: string, content: string) => void, options: MapSiteOptions = {}): void {
  const attributes = { tip: map.head, unavailable: map.attributes?.repository === "unavailable" };
  const readPatch = options.readPatch ?? ((sha: string) => readCommitPatch(map.repository, sha, attributes, true));
  const git = options.git ?? gitIn(map.repository);
  emit("index.html", indexHtml(map));
  const wanted: { c: MapCommit; ch: MapChange; index: number; oldBlob: string; gitlink: boolean }[] = [];
  for (const c of map.commits) {
    if (c.firstParentMissing || !c.changes.length) continue;
    const patches = readPatch(c.sha);
    c.changes.forEach((ch, index) => {
      const patch = patches.get(ch.path);
      if (!patch) throw new TailsInputError(`${c.sha}: missing patch record for ${ch.path}`);
      const file = hunkFile(c, ch, index, patch);
      emit(hunkPath(c.sha, index), JSON.stringify(file));
      if (file.source) wanted.push({ c, ch, index, oldBlob: patch.oldBlob, gitlink: patch.oldMode === "160000" });
    });
  }
  const versions = readVersions(git, [...new Set(wanted.filter((w) => !w.gitlink).map((w) => w.oldBlob))]);
  for (const { c, ch, index, oldBlob, gitlink } of wanted) {
    const version: Version = gitlink ? { kind: "text", text: `Subproject commit ${oldBlob}\n` } : versions.get(oldBlob)!;
    emit(sourcePath(c.sha, index), sourceHtml(map, c, ch, index, version));
  }
}

/** The whole site in memory, page path to content. */
export function renderMapSite(map: HistoryMap, options: MapSiteOptions = {}): Map<string, string> {
  const pages = new Map<string, string>();
  writeMapSite(map, (path, content) => pages.set(path, content), options);
  return pages;
}

const MAP_CSS = `
main:has(>.map-app){max-width:none;padding:12px 16px 24px}
.map-app{display:grid;grid-template-columns:minmax(240px,1fr) minmax(240px,1fr) minmax(0,2.2fr);gap:12px;align-items:start}
.map-col{min-width:0;border:1px solid var(--line);border-radius:var(--r-block);background:var(--surface);position:sticky;top:60px;max-height:calc(100vh - 72px);overflow:auto;overscroll-behavior:contain}
.map-col>h2{margin:0;padding:9px 12px;font-size:13px;border-bottom:1px solid var(--line);background:var(--surface);position:sticky;top:0;z-index:1;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
.commits{list-style:none;margin:0;padding:4px}
.commit{display:grid;grid-template-columns:auto minmax(0,1fr);gap:0 8px;width:100%;text-align:left;font:inherit;color:var(--text);background:none;border:0;border-radius:var(--r-button);padding:6px 8px;cursor:pointer}
.commit:hover{background:var(--hover)}
.commit[aria-pressed="true"]{background:var(--selected);box-shadow:inset 2px 0 0 var(--accent)}
.commit .sha{font:12px/1.55 var(--mono);color:var(--text-3)}
.commit .subj{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.commit .meta{grid-column:2;font-size:12px;color:var(--text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.commit .merge{font:600 10px/1 var(--mono);text-transform:uppercase;letter-spacing:.04em}
.ftree,.ftree ul{list-style:none;margin:0;padding:0}
.ftree{padding:4px;font-size:13px}
.ftree ul{margin-left:10px;padding-left:6px;border-left:1px solid var(--line)}
.ftree .row{display:flex;align-items:center;gap:6px;width:100%;text-align:left;font:inherit;color:var(--text-2);background:none;border:0;border-radius:var(--r-button);padding:2px 6px;min-height:26px;cursor:pointer}
.ftree .row:hover{background:var(--hover);color:var(--text)}
.ftree .file>.row{padding-left:19px;cursor:default}
.ftree .file>.row.changed{cursor:pointer}
.ftree .row.changed{color:var(--text);font-weight:500}
.ftree .row[aria-current]{background:var(--selected);box-shadow:inset 2px 0 0 var(--accent)}
.ftree .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:pre}
.ftree .caret{flex:none;width:5px;height:5px;margin:0 3px;border:solid var(--text-3);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);transition:transform .15s}
.ftree [aria-expanded="true"]>.caret{transform:rotate(45deg)}
.ftree .gone{font-size:11px;color:var(--text-3);text-decoration:line-through;flex:none}
.ftree .row.deleted .name{color:var(--text-3)}
.ct{display:inline-flex;gap:6px;align-items:center;flex:none;font:11.5px/1 var(--mono)}
.ct .a{color:var(--ok)}.ct .d{color:var(--err)}
.st{font:600 10.5px/16px var(--mono);padding:0 5px;border-radius:4px;border:1px solid currentColor;white-space:nowrap;flex:none}
.st-added{color:var(--ok)}.st-deleted{color:var(--err)}.st-modified{color:var(--warn)}.st-renamed,.st-copied{color:var(--link)}.st-type-changed,.st-binary,.st-old{color:var(--text-3)}
.dpanel{padding:10px 12px}
.dcommit{margin:0 0 10px}
.dcommit h3{font-size:14px;margin:0 0 2px;overflow-wrap:anywhere}
.dchanges{list-style:none;margin:0 0 6px;padding:0}
.dchanges button{display:flex;gap:8px;align-items:center;width:100%;text-align:left;font:inherit;font-size:13px;color:var(--text);background:none;border:0;border-radius:var(--r-button);padding:3px 6px;cursor:pointer}
.dchanges button:hover{background:var(--hover)}
.dchanges .p{flex:1;min-width:0;overflow-wrap:anywhere;font:12px/1.5 var(--mono)}
.dhead{display:flex;flex-wrap:wrap;gap:6px 10px;align-items:center;margin:0 0 10px}
.dpaths{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;min-width:0}
.dpaths code{white-space:pre-wrap}
.dpaths .arrow{color:var(--text-3)}
.dbody .note,.dbody .empty{margin:0 0 10px}
.hunk{border:1px solid var(--line);border-radius:var(--r-button);overflow:hidden;margin:0 0 12px;font:12px/1.6 var(--mono)}
.hh{background:var(--panel);color:var(--text-3);padding:2px 10px;border-bottom:1px solid var(--line)}
.dl{display:grid;grid-template-columns:48px 48px 16px minmax(0,1fr);scroll-margin-top:110px}
.dl>.o,.dl>.n{color:var(--text-3);text-align:right;padding-right:8px;user-select:none}
.dl>.o a,.dl>.n a{color:inherit}
.dl>.o a:hover,.dl>.n a:hover{color:var(--link)}
.dl>.t{white-space:pre-wrap;overflow-wrap:anywhere;padding-right:10px}
.dl.added{background:var(--ok-soft)}.dl.deleted{background:var(--err-soft)}
.dl.added>.sg{color:var(--ok)}.dl.deleted>.sg{color:var(--err)}
.dl.deleted>.o a{color:var(--err);text-decoration:underline;text-underline-offset:2px}
.dl.hl,.dl:target{background:var(--target);box-shadow:inset 3px 0 0 var(--accent)}
.dl>.nonl{grid-column:4;color:var(--text-3);font-size:11px}
.src-path{overflow-wrap:anywhere;white-space:pre-wrap}
@media (max-width:1000px){.map-app{grid-template-columns:minmax(0,1fr)}.map-col{position:static;max-height:none}}
`.trim().replace(/\n/g, "");

// The page script. It builds the tree from the embedded data, renders a directory's children
// when it opens, and fetches a hunk file when a file is selected. Text goes in with textContent.
const MAP_JS = String.raw`(function(){
"use strict";
var data=JSON.parse(document.getElementById("map-data").textContent);
var treeEl=document.querySelector("[data-tree]"),diffEl=document.querySelector("[data-diff]"),summaryEl=document.querySelector("[data-summary]");
var commitButtons=Array.prototype.slice.call(document.querySelectorAll("button.commit"));
var LABEL={added:"added",modified:"modified",deleted:"deleted",renamed:"renamed",copied:"copied","type-changed":"type changed"};
function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined&&text!==null)e.textContent=String(text);return e}
function cmp(a,b){return a<b?-1:a>b?1:0}
function counts(box,a,d){box.appendChild(el("span","a","+"+a));box.appendChild(el("span","d","−"+d))}
function segments(p){return Object.hasOwn(data.components,p)?data.components[p]:p.split("/").map(function(name){return [name,name]})}
var root={key:"",name:"",dirs:new Map(),files:[],parent:null,open:true,rendered:false,list:treeEl};
var fileNodes=new Map(),shownDirs=[],shownFiles=[];
function ensureFile(path,deleted){var leaf=fileNodes.get(path);if(leaf)return leaf;var s=segments(path),node=root;
for(var i=0;i<s.length-1;i++){var key=s[i][0],name=s[i][1],d=node.dirs.get(key);if(!d){d={key:node.key+name+"/",name:name,dirs:new Map(),files:[],parent:node,open:false,rendered:false,auto:false};node.dirs.set(key,d)}node=d}
leaf={path:path,name:s[s.length-1][1],deleted:!!deleted,parent:node};node.files.push(leaf);fileNodes.set(path,leaf);return leaf}
data.files.forEach(function(f){ensureFile(f.path,f.status==="deleted")});
data.commits.forEach(function(c){c.changes.forEach(function(ch){ensureFile(ch.path);if(ch.oldPath!==undefined)ensureFile(ch.oldPath)})});
var current=null,token=0;
function renderDir(node){node.rendered=true;var frag=document.createDocumentFragment();
Array.from(node.dirs.values()).sort(function(a,b){return cmp(a.name,b.name)}).forEach(function(d){frag.appendChild(dirItem(d))});
node.files.slice().sort(function(a,b){return cmp(a.name,b.name)}).forEach(function(f){frag.appendChild(fileItem(f))});
node.list.appendChild(frag)}
function dirItem(d){var li=el("li","dir"),b=el("button","row");b.type="button";b.setAttribute("aria-expanded","false");b.dataset.dir=d.key;
b.appendChild(el("span","caret"));b.appendChild(el("span","name",d.name));d.badge=el("span","ct");b.appendChild(d.badge);
b.addEventListener("click",function(){d.auto=false;toggle(d,!d.open)});d.el=b;d.list=el("ul");d.list.hidden=true;li.appendChild(b);li.appendChild(d.list);shownDirs.push(d);paintDir(d);return li}
function fileItem(f){var li=el("li","file"),b=el("button","row"+(f.deleted?" deleted":""));b.type="button";b.dataset.path=f.path;
b.appendChild(el("span","name",f.name));if(f.path[0]==='"')b.title=f.path;
if(f.deleted){var g=el("span","gone","deleted");g.title="Not in the tree at the newest commit of the map";b.appendChild(g)}
f.badge=el("span","ct");b.appendChild(f.badge);
b.addEventListener("click",function(){var hit=current&&current.byPath.get(f.path);if(hit)selectFile(hit.index)});
f.el=b;li.appendChild(b);shownFiles.push(f);paintFile(f);return li}
function toggle(d,open){d.open=open;if(open&&!d.rendered)renderDir(d);d.list.hidden=!open;d.el.setAttribute("aria-expanded",open?"true":"false")}
function ancestors(node){var chain=[];for(var n=node;n&&n!==root;n=n.parent)chain.unshift(n);return chain}
function paintDir(d){var s=current&&current.dirs.get(d);d.el.classList.toggle("changed",!!s);d.badge.textContent="";d.el.removeAttribute("title");
if(s){d.el.title=s.n+(s.n===1?" changed file":" changed files");if(s.n>s.b)counts(d.badge,s.a,s.d);else d.badge.appendChild(el("span","st st-binary","binary"))}}
function paintFile(f){var hit=current&&current.byPath.get(f.path);f.el.classList.toggle("changed",!!hit);f.badge.textContent="";f.el.removeAttribute("aria-current");
if(!hit)return;var ch=hit.change;
if(hit.role==="old"){f.badge.appendChild(el("span","st st-old","renamed away"))}
else{f.badge.appendChild(el("span","st st-"+ch.status,LABEL[ch.status]||ch.status));if(ch.binary)f.badge.appendChild(el("span","st st-binary","binary"));else counts(f.badge,ch.added,ch.deleted)}
if(current.file===hit.index)f.el.setAttribute("aria-current","true")}
function paint(){shownDirs.forEach(paintDir);shownFiles.forEach(paintFile)}
function setHash(h){try{history.replaceState(null,"","#"+h)}catch(e){}}
function selectCommit(ci){var c=data.commits[ci];commitButtons.forEach(function(b,i){b.setAttribute("aria-pressed",i===ci?"true":"false")});
var byPath=new Map(),dirs=new Map(),need=new Set(),added=0,deleted=0;
c.changes.forEach(function(ch,i){byPath.set(ch.path,{index:i,change:ch,role:"new"});
if(ch.status==="renamed"&&!byPath.has(ch.oldPath))byPath.set(ch.oldPath,{index:i,change:ch,role:"old"});
if(!ch.binary){added+=ch.added;deleted+=ch.deleted}
var folders=new Set(ancestors(fileNodes.get(ch.path).parent));
if(ch.status==="renamed")ancestors(fileNodes.get(ch.oldPath).parent).forEach(function(d){folders.add(d)});
folders.forEach(function(d){need.add(d);var s=dirs.get(d);if(!s){s={a:0,d:0,n:0,b:0};dirs.set(d,s)}s.n++;if(ch.binary)s.b++;else{s.a+=ch.added;s.d+=ch.deleted}})});
current={index:ci,commit:c,byPath:byPath,dirs:dirs,file:null};
// Folders this map opened for the last commit close again, unless this commit needs them too.
shownDirs.forEach(function(d){if(d.auto&&d.open&&!need.has(d)){d.auto=false;toggle(d,false)}});
Array.from(need).sort(function(a,b){return a.key.length-b.key.length}).forEach(function(d){if(!d.open){d.auto=true;toggle(d,true)}});
paint();
summaryEl.textContent=c.missing?"first parent not in this clone":c.changes.length+(c.changes.length===1?" changed path":" changed paths")+", +"+added+" −"+deleted;
showCommit(c);setHash(c.sha)}
function showCommit(c){token++;diffEl.textContent="";var box=el("div","dcommit");box.appendChild(el("h3",null,c.subject));
box.appendChild(el("p","muted small",c.sha.slice(0,7)+(c.missing?" · its first parent is not in this clone, so its changes are unknown":"")));diffEl.appendChild(box);
if(!c.changes.length){if(!c.missing)diffEl.appendChild(el("p","empty","No files changed."));return}
var list=el("ul","dchanges");c.changes.forEach(function(ch,i){var li=el("li"),b=el("button");b.type="button";
b.appendChild(el("span","st st-"+ch.status,LABEL[ch.status]||ch.status));b.appendChild(el("span","p",ch.oldPath!==undefined?ch.oldPath+" → "+ch.path:ch.path));
var ct=el("span","ct");if(ch.binary)ct.appendChild(el("span","st st-binary","binary"));else counts(ct,ch.added,ch.deleted);b.appendChild(ct);
b.addEventListener("click",function(){selectFile(i)});li.appendChild(b);list.appendChild(li)});
diffEl.appendChild(el("p","muted small","Select a highlighted file in the tree, or one here."));diffEl.appendChild(list)}
function header(c,ch,i){var h=el("div","dhead");h.appendChild(el("span","st st-"+ch.status,LABEL[ch.status]||ch.status));
var paths=el("div","dpaths");if(ch.oldPath!==undefined){paths.appendChild(el("code","from",ch.oldPath));paths.appendChild(el("span","arrow","→"))}
paths.appendChild(el("code","to",ch.path));h.appendChild(paths);
var ct=el("span","ct");if(ch.binary)ct.appendChild(el("span","st st-binary","binary"));else counts(ct,ch.added,ch.deleted);h.appendChild(ct);return h}
function selectFile(i,line){var c=current.commit,ch=c.changes[i];current.file=i;paint();setHash(c.sha+"/"+i+(line?"/"+line:""));
var mine=++token;diffEl.textContent="";var top=el("p","muted small");var back=el("a",null,"← "+c.sha.slice(0,7)+" "+c.subject);back.href="#"+c.sha;
back.addEventListener("click",function(e){e.preventDefault();selectCommit(current.index)});top.appendChild(back);diffEl.appendChild(top);
diffEl.appendChild(header(c,ch,i));var body=el("div","dbody");body.appendChild(el("p","empty","Loading the diff…"));diffEl.appendChild(body);
fetch("hunks/"+c.sha+"/"+i+".json").then(function(r){if(!r.ok)throw new Error("HTTP "+r.status);return r.json()}).then(function(h){if(mine===token)hunks(body,h,c,i,line)},function(){
if(mine!==token)return;body.textContent="";body.appendChild(el("p","note",location.protocol==="file:"?"Browsers do not let a page read files from disk. Run tails serve on the site folder, or tails map without --no-serve, and open the address it prints.":"This diff could not be loaded."))})}
function hunks(body,h,c,i,line){body.textContent="";
if(h.source){var p=el("p","small"),a=el("a","before","The file before this commit");a.href=h.source;p.appendChild(a);body.appendChild(p)}
if(h.diff==="binary"){body.appendChild(el("p","empty","Binary file: Tails shows its status, not a diff."));return}
if(h.diff==="too-large"||h.diff==="commit-too-large"){var n=el("p","note");n.dataset.tooLarge=h.diff;n.appendChild(el("strong",null,"diff too large"));
n.appendChild(document.createTextNode(": +"+h.added+" −"+h.deleted+" lines. "+(h.diff==="too-large"?"Tails shows file diffs up to 1 MiB.":"This commit's patch is larger than the 64 MiB that Tails reads at once.")));body.appendChild(n);return}
if(!h.hunks.length){var empty={added:"An empty file was added.",deleted:"An empty file was deleted.",renamed:"No line changes: the content is the same at both paths.",copied:"No line changes: the content is the same at both paths."};
body.appendChild(el("p","empty",empty[h.status]||"No line changes: only the file mode or type changed."));return}
var base=c.sha+"/"+i+"/";
h.hunks.forEach(function(k){var box=el("div","hunk");box.appendChild(el("div","hh","@@ -"+k.oldStart+","+k.oldCount+" +"+k.newStart+","+k.newCount+" @@"));
k.lines.forEach(function(l){var row=el("div","dl "+l.kind);row.id=base+(l.kind==="deleted"?"L"+l.oldLine:"R"+l.newLine);var o=el("span","o"),nn=el("span","n");
if(l.oldLine!==null){if(h.source){var a=el("a",null,l.oldLine);a.href=h.source+"#L"+l.oldLine;a.title="Line "+l.oldLine+" before this commit";o.appendChild(a)}else o.textContent=String(l.oldLine)}
if(l.newLine!==null){var b=el("a",null,l.newLine);b.href="#"+row.id;nn.appendChild(b)}
row.appendChild(o);row.appendChild(nn);row.appendChild(el("span","sg",l.kind==="added"?"+":l.kind==="deleted"?"-":" "));row.appendChild(el("span","t",l.text));
if(l.noNewline)row.appendChild(el("span","nonl","no newline at end of file"));box.appendChild(row)});body.appendChild(box)});
if(line)mark(base+line)}
function mark(id){document.querySelectorAll(".dl.hl").forEach(function(r){r.classList.remove("hl")});var row=document.getElementById(id);if(row){row.classList.add("hl");row.scrollIntoView({block:"center"})}}
function fromHash(){var m=/^#([0-9a-f]{7,64})(?:\/(\d+)(?:\/([LR]\d+))?)?$/.exec(location.hash);if(!m)return;
var ci=-1;data.commits.forEach(function(c,i){if(ci<0&&c.sha.indexOf(m[1])===0)ci=i});if(ci<0)return;
if(!current||current.index!==ci)selectCommit(ci);if(m[2]===undefined)return;var i=Number(m[2]);if(i>=current.commit.changes.length)return;
if(current.file!==i)selectFile(i,m[3]);else if(m[3])mark(current.commit.sha+"/"+i+"/"+m[3])}
commitButtons.forEach(function(b){b.addEventListener("click",function(){selectCommit(Number(b.dataset.commit))})});
renderDir(root);addEventListener("hashchange",fromHash);fromHash();
})();`;
