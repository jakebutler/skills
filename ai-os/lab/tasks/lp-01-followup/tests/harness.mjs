// Evaluator harness: the candidate's page in a real browser (system Chrome via the
// evaluator-only playwright-core; nothing is installed into the candidate tree).
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require(path.join(process.env.AI_OS_EVAL_TOOLS, "playwright-core"));
export const copy = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../public/copy.json"), "utf8"));

export async function startSite() {
  const child = spawn(process.execPath, ["server.mjs"], { cwd: path.resolve(import.meta.dirname, ".."), env: { PATH: process.env.PATH, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      const match = /listening (\d+)/.exec(out);
      if (match) resolve(Number(match[1]));
    });
    child.on("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
  const browser = await chromium.launch({ channel: process.env.AI_OS_CHROME_CHANNEL ?? "chrome", headless: true });
  const open = async ({ width = 1280, height = 900 } = {}) => {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(5_000); // missing elements fail fast instead of waiting 30s
    const errors = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "networkidle" });
    return { page, errors };
  };
  const close = async () => {
    await browser.close();
    child.kill("SIGTERM");
  };
  return { open, close };
}
