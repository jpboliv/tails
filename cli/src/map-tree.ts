import type { HistoryMap, MapChange } from "./history-map.js";

export const TREE_PAGE_SIZE = 200;

interface PageData {
  commits: { sha: string; subject: string; missing: boolean; changes: Omit<MapChange, "id">[] }[];
  files: HistoryMap["files"];
  components: Record<string, [string, string][]>;
}

interface TreeNode {
  name: string;
  path: string;
  parent: Folder | null;
  headCount: number;
}
interface Folder extends TreeNode {
  dirs: Map<string, Folder>;
  files: TreeNode[];
  children?: TreeNode[];
  open: boolean;
}
interface Totals { files: number; binary: number; added: number; deleted: number }

/** Embedded in the offline map as compiled JavaScript. Keep its browser helpers inside the function. */
export function createMapTree(data: PageData, pageSize: number, onFile: (i: number) => void,
  onCommit: (i: number) => void, onLayout: () => void) {
  function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
    const node = document.createElement(tag);
    node.className = cls;
    node.textContent = text;
    return node;
  }
  const tree = document.querySelector<HTMLElement>("[data-tree]")!;
  const summary = document.querySelector<HTMLElement>("[data-summary]")!;
  const pager = document.querySelector<HTMLElement>("[data-tree-pages]")!;
  const prev = pager.querySelector<HTMLButtonElement>("[data-prev]")!;
  const next = pager.querySelector<HTMLButtonElement>("[data-next]")!;
  const rangeLabel = pager.querySelector("output")!;
  const compare = document.querySelector<HTMLButtonElement>("[data-compare]")!;
  const lens = document.querySelector<HTMLFieldSetElement>("[data-lens]")!;
  const sliders = Array.from(lens.querySelectorAll("input"));
  const labels = Array.from(lens.querySelectorAll("output"));
  const commitButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("button.commit"));

  function folder(name: string, parent: Folder | null): Folder {
    return { name, path: parent ? parent.path + name + "/" : "", parent, headCount: 0, dirs: new Map(), files: [], open: false };
  }
  function isFolder(node: TreeNode): node is Folder { return "dirs" in node; }
  const root = folder("", null);
  const files = new Map<string, TreeNode>();
  function addFile(path: string, present = false) {
    if (files.has(path)) return;
    const parts = Object.hasOwn(data.components, path) ? data.components[path]! : path.split("/").map((name) => [name, name]);
    let dir = root;
    for (const [key, name] of parts.slice(0, -1)) {
      let child = dir.dirs.get(key!);
      if (!child) { child = folder(name!, dir); dir.dirs.set(key!, child); }
      dir = child;
    }
    const node = { name: parts.at(-1)![1]!, path, parent: dir, headCount: Number(present) };
    files.set(path, node);
    dir.files.push(node);
    if (present) for (let d: Folder | null = dir; d; d = d.parent) d.headCount++;
  }
  for (const f of data.files) addFile(f.path, f.status === "present");
  for (const c of data.commits) for (const ch of c.changes) {
    addFile(ch.path);
    if (ch.oldPath !== undefined) addFile(ch.oldPath);
  }

  let selected = -1, selectedFile = -1, page = 0;
  let visible: TreeNode[] = [];
  const rows = new Map<TreeNode, HTMLButtonElement>();
  const hits = new Map<TreeNode, { index: number; old: boolean }>();
  const totals = new Map<Folder, Totals>();
  const autoOpened = new Set<Folder>();
  const layout = new Map<TreeNode, "added" | "removed">();
  const byName = (a: TreeNode, b: TreeNode) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

  function openAncestors(dirs: Set<Folder>) {
    for (const dir of autoOpened) dir.open = false;
    autoOpened.clear();
    for (const dir of dirs) if (!dir.open) { dir.open = true; autoOpened.add(dir); }
  }
  function addParents(node: TreeNode, dirs: Set<Folder>) {
    for (let d = node.parent; d && d !== root; d = d.parent) dirs.add(d);
  }
  function counts(box: HTMLElement, added: number, deleted: number) {
    box.append(element("span", "a", "+" + added), element("span", "d", "−" + deleted));
  }
  function badge(box: HTMLElement, cls: string, label: string) { box.append(element("span", "st st-" + cls, label)); }

  function row(node: TreeNode) {
    const b = element("button", "row");
    b.type = "button";
    rows.set(node, b);
    if (isFolder(node)) {
      b.dataset.dir = node.path;
      b.setAttribute("aria-expanded", String(node.open));
      b.append(element("span", "caret"));
      b.onclick = () => {
        node.open = !node.open;
        autoOpened.delete(node);
        rebuild(node);
        rows.get(node)?.focus();
      };
    } else {
      b.dataset.path = node.path;
      b.onclick = () => { const hit = hits.get(node); if (hit) onFile(hit.index); };
    }
    b.append(element("span", "name", node.name));
    const details = element("span", "ct");
    if (!lens.hidden) {
      const status = layout.get(node);
      if (status) { b.dataset.layout = status; badge(details, status === "added" ? "added" : "deleted", status); }
    } else if (isFolder(node)) {
      const sum = totals.get(node);
      if (sum) {
        b.classList.add("changed");
        b.title = sum.files + (sum.files === 1 ? " changed file" : " changed files");
        if (sum.files === sum.binary) badge(details, "binary", "binary");
        else counts(details, sum.added, sum.deleted);
      }
    } else {
      if (!node.headCount) {
        b.classList.add("deleted");
        const gone = element("span", "gone", "deleted");
        gone.title = "Not in the tree at the newest commit of the map";
        b.append(gone);
      }
      const hit = hits.get(node);
      if (hit) {
        b.classList.add("changed");
        const ch = data.commits[selected]!.changes[hit.index]!;
        if (hit.old) badge(details, "old", "renamed away");
        else {
          badge(details, ch.status, ch.status.replace("-", " "));
          if (ch.binary) badge(details, "binary", "binary");
          else counts(details, ch.added!, ch.deleted!);
        }
        if (hit.index === selectedFile) b.setAttribute("aria-current", "true");
      }
    }
    if (!b.title && node.path.startsWith('"')) b.title = node.path;
    b.append(details);
    return b;
  }

  function renderPage() {
    rows.clear();
    const start = page * pageSize;
    const fragment = document.createDocumentFragment();
    const lists = new Map<Folder, HTMLUListElement>();
    for (const node of visible.slice(start, start + pageSize)) {
      const dir = isFolder(node);
      const li = element("li", dir ? "dir" : "file");
      const button = row(node);
      li.append(button);
      if (dir && node.open) {
        const list = element("ul");
        lists.set(node, list);
        li.append(list);
      }
      const parent = lists.get(node.parent!);
      if (!parent && node.parent !== root) {
        // A page may start inside a folder whose own row was on an earlier page.
        button.querySelector(".name")!.textContent = node.path;
      }
      (parent ?? fragment).append(li);
    }
    tree.replaceChildren(fragment);
    pager.hidden = visible.length <= pageSize;
    prev.disabled = page === 0;
    next.disabled = start + pageSize >= visible.length;
    rangeLabel.textContent = (start + 1) + "–" + Math.min(start + pageSize, visible.length) + " of " + visible.length;
  }
  function rebuild(anchor?: TreeNode) {
    visible = [];
    function visit(dir: Folder) {
      dir.children ??= [...Array.from(dir.dirs.values()).sort(byName), ...dir.files.sort(byName)];
      for (const node of dir.children) {
        visible.push(node);
        if (isFolder(node) && node.open) visit(node);
      }
    }
    visit(root);
    const first = anchor ? visible.indexOf(anchor) : visible.findIndex((node) => layout.has(node));
    page = Math.max(0, Math.floor(first / pageSize));
    renderPage();
  }
  function turnPage(step: number) {
    page += step;
    renderPage();
    rows.values().next().value?.focus();
  }
  prev.onclick = () => turnPage(-1);
  next.onclick = () => turnPage(1);

  function selectCommit(index: number) {
    selected = index;
    selectedFile = -1;
    hits.clear(); totals.clear(); layout.clear();
    lens.hidden = true;
    compare.setAttribute("aria-pressed", "false");
    commitButtons.forEach((b, i) => { delete b.dataset.endpoint; b.setAttribute("aria-pressed", String(i === index)); });
    const commit = data.commits[index]!;
    let added = 0, deleted = 0;
    commit.changes.forEach((ch, i) => {
      const node = files.get(ch.path)!;
      hits.set(node, { index: i, old: false });
      const parents = new Set<Folder>();
      addParents(node, parents);
      if (ch.status === "renamed") {
        const old = files.get(ch.oldPath!)!;
        if (!hits.has(old)) hits.set(old, { index: i, old: true });
        addParents(old, parents);
      }
      for (const d of parents) {
        const sum = totals.get(d) ?? { files: 0, added: 0, deleted: 0, binary: 0 };
        sum.files++; sum.binary += Number(ch.binary); sum.added += ch.added ?? 0; sum.deleted += ch.deleted ?? 0;
        totals.set(d, sum);
      }
      added += ch.added ?? 0; deleted += ch.deleted ?? 0;
    });
    openAncestors(new Set(totals.keys()));
    rebuild(commit.changes.length ? files.get(commit.changes[0]!.path) : undefined);
    summary.textContent = commit.missing ? "first parent not in this clone" :
      commit.changes.length + (commit.changes.length === 1 ? " changed path" : " changed paths") + ", +" + added + " −" + deleted;
  }

  // Undo newer commits from the known tip. Only paths with a different count need an entry.
  // A directory exists at a snapshot if any file beneath it exists, including unchanged files.
  function snapshot(index: number) {
    const changed = new Map<TreeNode, number>();
    function undo(path: string, delta: number) {
      for (let n: TreeNode | null = files.get(path)!; n && n !== root; n = n.parent) {
        const count = (changed.get(n) ?? n.headCount) + delta;
        if (count === n.headCount) changed.delete(n);
        else changed.set(n, count);
      }
    }
    for (const c of data.commits.slice(0, index)) for (const ch of c.changes) {
      if (ch.status === "deleted") undo(ch.path, 1);
      if (ch.status === "added" || ch.status === "copied" || ch.status === "renamed") undo(ch.path, -1);
      if (ch.status === "renamed") undo(ch.oldPath!, 1);
    }
    return changed;
  }
  function updateLayout() {
    const last = data.commits.length - 1;
    const [from, to] = sliders.map((s, i) => {
      const index = last - s.valueAsNumber;
      const c = data.commits[Math.min(index, last)]!;
      const label = (index > last ? "Before " : "") + c.sha.slice(0, 7) + " " + c.subject;
      labels[i]!.textContent = label;
      s.setAttribute("aria-valuetext", label);
      return index;
    }) as [number, number];
    const before = snapshot(from), after = snapshot(to);
    hits.clear(); totals.clear(); layout.clear();
    const dirs = new Set<Folder>();
    let added = 0, removed = 0, foldersAdded = 0, foldersRemoved = 0;
    for (const node of new Set([...before.keys(), ...after.keys()])) {
      const was = (before.get(node) ?? node.headCount) > 0;
      const now = (after.get(node) ?? node.headCount) > 0;
      if (was === now) continue;
      layout.set(node, now ? "added" : "removed");
      addParents(node, dirs);
      if (isFolder(node)) { if (now) foldersAdded++; else foldersRemoved++; }
      else if (now) added++; else removed++;
    }
    commitButtons.forEach((b, i) => {
      const label = i === from && i === to ? "From and to" : i === from ? "From" : i === to ? "To" : "";
      if (label) b.dataset.endpoint = label;
      else delete b.dataset.endpoint;
      b.setAttribute("aria-pressed", String(!!label));
    });
    openAncestors(dirs);
    rebuild();
    summary.textContent = layout.size ? "Files +" + added + " −" + removed + " · Folders +" + foldersAdded + " −" + foldersRemoved : "No layout changes";
  }
  document.querySelector(".commits")!.addEventListener("click", (event) => {
    const point = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-from],[data-to]") : null;
    if (!point) return;
    const from = point.dataset.from;
    sliders[from === undefined ? 1 : 0]!.value = String(data.commits.length - 1 - Number(from ?? point.dataset.to));
    updateLayout();
  });
  for (const slider of sliders) slider.oninput = updateLayout;
  compare.onclick = () => {
    if (!lens.hidden) { onCommit(data.commits.length - 1 - Math.max(0, sliders[1]!.valueAsNumber)); return; }
    lens.hidden = false;
    compare.setAttribute("aria-pressed", "true");
    if (selected >= 0) sliders[1]!.value = String(data.commits.length - 1 - selected);
    onLayout();
    updateLayout();
  };
  rebuild();
  return {
    selectCommit,
    selectFile(index: number) {
      selectedFile = index;
      const file = files.get(data.commits[selected]!.changes[index]!.path)!;
      if (!rows.has(file)) {
        const dirs = new Set<Folder>();
        addParents(file, dirs);
        for (const d of dirs) if (!d.open) { d.open = true; autoOpened.add(d); }
        rebuild(file);
      }
      for (const [node, b] of rows) {
        if (hits.get(node)?.index === index) b.setAttribute("aria-current", "true");
        else b.removeAttribute("aria-current");
      }
    },
  };
}
