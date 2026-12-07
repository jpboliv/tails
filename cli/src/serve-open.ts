// Serve a generated site on loopback and open it, for `tails feature` and `tails map`.
import { spawn } from "node:child_process";
import type { Server } from "node:http";
import { TailsInputError } from "./model.js";
import { serve } from "./serve.js";

function openBrowser(url: string): void {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    spawn(cmd as string, args as string[], { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  } catch {
    // The address is printed; opening a browser is a convenience.
  }
}

/** Serves `site` on 127.0.0.1, moving to the next port when one is taken, and prints its address after `label`. */
export async function serveAndOpen(site: string, port: number, open: boolean, label: string): Promise<Server> {
  const last = Math.min(port + 19, 65535);
  for (let p = port; p <= last; p++) {
    try {
      const server = await serve(site, p);
      const address = server.address();
      const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : p}/`;
      console.log(`${label}: open ${url} (Ctrl+C to stop)`);
      if (open) openBrowser(url);
      return server;
    } catch (e) {
      if ((e as { code?: string }).code !== "EADDRINUSE") throw e;
    }
  }
  throw new TailsInputError(`ports ${port} to ${last} are all in use; pass --port`);
}
