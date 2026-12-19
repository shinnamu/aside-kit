import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const post = fileURLToPath(new URL("../panel/slack/cli/post.sh", import.meta.url));

export function postDryRun(body, env, channel = "CTEST") {
  return new Promise((resolve, reject) => {
    const child = execFile("bash", [post, "--dry-run", channel], { env, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") return reject(error);
      resolve({ status: error?.code ?? 0, stdout, stderr });
    });
    child.stdin.on("error", reject);
    child.stdin.end(body);
  });
}
