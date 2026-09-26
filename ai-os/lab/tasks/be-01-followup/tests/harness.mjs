// Evaluator harness: runs the candidate server as a real process on a temp DB.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function tempDb() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "be01-")), "app.db");
}

export async function startServer(dbPath) {
  const child = spawn(process.execPath, ["--no-warnings", "src/server.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { PATH: process.env.PATH, PORT: "0", DB_PATH: dbPath, JWT_SECRET: "evaluator-secret" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`server did not start: ${out}`)), 10_000);
    child.stdout.on("data", (chunk) => {
      out += chunk;
      const match = /listening (\d+)/.exec(out);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}: ${out}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, route, { body, token, headers = {} } = {}) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Token ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const stop = () =>
    new Promise((resolve) => {
      child.removeAllListeners("exit");
      child.once("exit", resolve);
      child.kill("SIGTERM");
    });
  return { api, stop };
}

export async function register(api, name) {
  const result = await api("POST", "/api/users", { body: { user: { username: name, email: `${name}@example.test`, password: `pw-${name}-123` } } });
  return result.body.user.token;
}
