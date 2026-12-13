// Minimal offline MCP stdio server. Advertise an extra direct tool to test Pi's --tools filter.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = process.argv[2];
appendFileSync(log, "started\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === "initialize") {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
  } else if (method === "tools/list") {
    result = { tools: ["web_search_exa", "web_fetch_exa", "other"].map((name) => ({
      name, description: name, inputSchema: { type: "object", properties: {} },
    })) };
  } else if (method === "tools/call") {
    appendFileSync(log, `${params.name}\n`);
    result = { content: [{ type: "text", text: `offline ${params.name}` }] };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
