// An stdio-only adapter. The credentialed flow stays in the driver; this process holds only a socket path.
import { request } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { toolSpecs, type Reply } from "../demos/agentflow/live-flow";

const socketPath = process.argv[2];
if (!socketPath) process.exit(1);
const mcp = new McpServer({ name: "firstack", version: "1.0.0" });
for (const [name, spec] of Object.entries(toolSpecs)) {
  mcp.registerTool(name, spec, async (args) => {
    const reply = await new Promise<Reply>((resolve) => {
      const fallback: Reply = { text: "FirstAck demo driver unavailable. Stop; do not retry an ambiguous run.", error: true };
      const req = request({ socketPath, path: `/${name}`, method: "POST", timeout: 310_000 }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("error", () => resolve(fallback));
        res.on("data", (part) => { data += part; });
        res.on("end", () => {
          try { resolve(JSON.parse(data) as Reply); } catch { resolve(fallback); }
        });
      });
      req.on("error", () => resolve(fallback));
      req.on("timeout", () => req.destroy());
      req.end(JSON.stringify(args));
    });
    return { content: [{ type: "text" as const, text: reply.text }], isError: reply.error === true };
  });
}
await mcp.connect(new StdioServerTransport());
