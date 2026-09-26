// Static server and local signup stub for LP-01. Do not modify.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "public");
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png" };
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  if (request.method === "POST" && url.pathname === "/api/signup") {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    let email = "";
    try {
      email = String(JSON.parse(raw || "{}").email ?? "");
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 400));
    const status = !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? 422 : email.endsWith("@fail.test") ? 500 : 200;
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(status === 200 ? { ok: true } : { error: status === 422 ? "invalid email" : "server error" }));
    return;
  }
  const file = path.resolve(root, `.${url.pathname === "/" ? "/index.html" : url.pathname}`);
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    response.writeHead(404).end("not found");
    return;
  }
  response.writeHead(200, { "Content-Type": types[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(response);
});
server.listen(Number(process.env.PORT ?? 0), "127.0.0.1", () => console.log(`listening ${server.address().port}`));
