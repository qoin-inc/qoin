import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function verifyNetlifyServerBundle(root) {
  const archive = join(root, ".netlify", "functions", "___netlify-server-handler.zip");
  const result = spawnSync("tar", ["-tf", archive], { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    throw new Error("Deployment blocked: cannot inspect the Netlify server bundle. Run Netlify build and ensure tar is available.");
  }
  const serverModule = "node_modules/next/dist/server/lib/start-server.js";
  const files = result.stdout.split(/\r?\n/);
  if (!files.some((file) => file === serverModule || file.endsWith("/" + serverModule))) {
    throw new Error("Deployment blocked: the Netlify server bundle is missing Next.js start-server.js. Install dependencies in this worktree and rebuild with Netlify.");
  }
  return createHash("sha256").update(readFileSync(archive)).digest("hex");
}
