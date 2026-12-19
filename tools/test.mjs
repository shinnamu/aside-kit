import { spawn } from "node:child_process";
import { once } from "node:events";

await Promise.all(process.argv.slice(2).map(async (suite) => {
  const child = spawn(process.execPath, [process.env.npm_execpath, "run", suite], { stdio: "inherit" });
  const [code] = await once(child, "close");
  if (code !== 0) process.exitCode = 1;
}));
