// BE-01 scaffold: implement the API described in INSTRUCTION.md.
import http from "node:http";

const server = http.createServer((request, response) => {
  response.writeHead(501, { "Content-Type": "application/json" });
  response.end(JSON.stringify({ errors: { server: ["not implemented"] } }));
});
server.listen(Number(process.env.PORT ?? 0), () => console.log(`listening ${server.address().port}`));
