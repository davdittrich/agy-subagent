import { fileURLToPath } from "node:url";

export default (pi) =>
  pi.registerMcpServer("agy-subagent", {
    command: "node",
    args: [fileURLToPath(new URL("dist/server.cjs", import.meta.url))],
    timeout: 1800,
    exposure: "direct",
  });
