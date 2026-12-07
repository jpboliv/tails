import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { get, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { run } from "../src/cli.js";
import { featureCommand } from "../src/feature-cli.js";
import { serve } from "../src/serve.js";
import { cli, fixture, read, tmp } from "./helpers.js";
import { commit, repository } from "./map-helpers.js";

test("serve answers site pages over http and refuses paths outside the site", async () => {
  const root = tmp();
  const site = join(root, "site");
  mkdirSync(join(site, "prds"), { recursive: true });
  writeFileSync(join(site, "index.html"), "<h1>home</h1>");
  writeFileSync(join(site, "prds", "a.html"), "<h1>a</h1>");
  writeFileSync(join(root, "secret.txt"), "no");
  symlinkSync(join(root, "secret.txt"), join(site, "leak.txt"));
  symlinkSync(root, join(site, "outside"), "dir");
  symlinkSync(join(root, "missing.txt"), join(site, "broken.txt"));
  const server = await serve(site, 0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(await home.text(), "<h1>home</h1>");
    assert.equal(await (await fetch(`${base}/prds/a.html#FR-1`)).text(), "<h1>a</h1>");
    assert.equal((await fetch(`${base}/%2e%2e/secret.txt`)).status, 404);
    assert.equal((await fetch(`${base}/missing.html`)).status, 404);
    for (const path of ["leak.txt", "outside/secret.txt", "broken.txt", "%00"]) {
      assert.equal((await fetch(`${base}/${path}`)).status, 404, path);
    }
    assert.equal((await fetch(base)).status, 200, "bad requests do not stop the server");
  } finally {
    server.close();
  }
});

test("serve on a missing directory is an input error", () => {
  const r = cli("serve", join(tmp(), "nope"), "--port", "0");
  assert.equal(r.code, 2);
  assert.match(r.stderr, /not a directory/);
  assert.equal(cli("serve", "--port", "http").code, 2);
});

for (const command of ["serve", "feature", "map"]) {
  test(`tails ${command} preview enforces the printed host, port and origin`, { timeout: 15_000 }, async (t) => {
    const dir = tmp();
    let server: Server | undefined;
    const listen = Server.prototype.listen;
    t.mock.method(Server.prototype, "listen", function (this: Server, ...args: unknown[]) {
      server = this;
      return Reflect.apply(listen, this, args);
    });
    const printed = new Promise<string>((resolve) => {
      t.mock.method(console, "log", (line: string) => {
        const address = /http:\/\/127\.0\.0\.1:\d+\//.exec(line);
        if (address) resolve(address[0]);
      });
    });
    try {
      let document: string;
      if (command === "feature") {
        writeFileSync(join(dir, "loans.yml"), "name: Tool loans\nprd: https://github.com/acme/docs/blob/main/prds/loans.md\n");
        const code = await featureCommand(["loans"], { home: dir, port: 0, open: false, serve: true, links: { prd: [], tdd: [], tests: [] }, prs: [] }, {
          pull() { throw new Error("unexpected PR"); }, pullFiles: () => [], commit: () => "a".repeat(40),
          file: () => read(join(fixture("records"), "prds/LIB-1-loans.md")),
        });
        assert.equal(code, 0);
        document = read(join(dir, "reports", "loans", "site", "index.html"));
      } else if (command === "map") {
        const repo = repository();
        writeFileSync(join(repo, "file"), "preview\n"); commit(repo, "root");
        assert.equal(await run(["map", "--repo", repo, "--out", dir, "--port", "0", "--no-open"]), 0);
        document = read(join(dir, "site", "index.html"));
      } else {
        document = "<h1>Preview fixture</h1>";
        writeFileSync(join(dir, "index.html"), document);
        assert.equal(run(["serve", dir, "--port", "0"]), 0);
      }
      const url = new URL(await printed);
      // The socket always connects to our local fixture. Only the request headers vary.
      async function response(headers: Record<string, string>) {
        return new Promise<{ status: number; body: string }>((ok, fail) => {
          get(url, { headers }, (res) => {
            const data: Buffer[] = [];
            res.on("data", (chunk: Buffer) => data.push(chunk));
            res.on("end", () => {
              try {
                assert.equal(Object.keys(res.headers).some((key) => key.startsWith("access-control-")), false);
                ok({ status: res.statusCode!, body: Buffer.concat(data).toString() });
              } catch (e) { fail(e); }
            });
            res.on("error", fail);
          }).on("error", fail);
        });
      }
      assert.deepEqual(await response({}), { status: 200, body: document });
      assert.deepEqual(await response({ Origin: url.origin }), { status: 200, body: document });
      const refusals: Record<string, string>[] = [{ Host: `example.invalid:${url.port}` }, { Host: "127.0.0.1:0" },
        { Host: `localhost:${url.port}` }, { Origin: "https://example.invalid" }, { Origin: "null" }];
      const replies = await Promise.all(refusals.map(response));
      assert.deepEqual(replies.map((r) => r.status), refusals.map(() => 403));
      for (const reply of replies) assert.equal(reply.body, `Open the printed address: ${url.href}\n`);
    } finally { if (server) await new Promise<void>((ok) => server!.close(() => ok())); }
  });
}
