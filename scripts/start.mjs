import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
const names = [
  "auth",
  "catalog",
  "inventory",
  "orders",
  "payments",
  "shipping",
];
const lab5 = process.argv.includes("--lab5");
const lab4 = lab5 || process.argv.includes("--lab4");
if (lab4) names.push("analytics");
const children = [];
const key = process.env.INTERNAL_KEY || randomBytes(32).toString("hex");
const stackEnv = { ...process.env, ...(lab4 ? { LAB4: "1" } : {}), INTERNAL_KEY: key };
if (lab5) {
  stackEnv.REGISTRY_URL ||= `http://127.0.0.1:${stackEnv.REGISTRY_PORT || 8079}`;
  stackEnv.GATEWAY_INTERNAL_URL ||= `http://127.0.0.1:${stackEnv.GATEWAY_PORT || 8080}`;
  for (const component of ["registry", "gateway"]) {
    children.push(spawn(process.execPath, [`backend/infrastructure/${component}.mjs`], {
      stdio: "inherit", env: stackEnv,
    }));
  }
}
for (const name of names) {
  const env = { ...stackEnv };
  const servicePort = env[name.toUpperCase() + "_PORT"];
  if (lab5 && servicePort) env.PORT = servicePort;
  children.push(spawn(process.execPath, [`backend/services/${name}/index.mjs`], {
    stdio: "inherit", env,
  }));
}
if (!process.argv.includes("--backend-only")) {
  children.push(spawn("npm", ["run", "dev", "--", "--host", "127.0.0.1", "--strictPort"], {
    stdio: "inherit",
  }));
}
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  for (const p of children) p.kill("SIGTERM");
  setTimeout(() => process.exit(process.exitCode), 800);
}
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, stop);
for (const p of children)
  p.on("exit", (c) => {
    if (c && !stopping) {
      console.error("A service exited with", c);
      process.exitCode = c;
      stop();
    }
  });
