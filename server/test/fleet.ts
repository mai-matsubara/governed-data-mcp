/**
 * Several server processes, as replicas behind a load balancer would be: each a real `gdm serve`
 * process with its own MCP connection, all for the same people. `stateEnv(i)` decides where
 * server i keeps its state.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ROOT } from "./helpers.js";

const CLI = join(ROOT, "server", "dist", "src", "cli.js");
const NODE_ARGS = ["--disable-warning=ExperimentalWarning", CLI];
const run = promisify(execFile);

export function buildServer() {
  execFileSync("npx", ["tsc", "-p", "tsconfig.build.json"], { cwd: join(ROOT, "server") });
}

export interface Server {
  index: number;
  subject: string;
  env: Record<string, string>;
  call(name: string, args?: Record<string, unknown>): Promise<Record<string, any>>;
  /** Runs the approvals CLI against this server's state. */
  cli(...args: string[]): Promise<string>;
  close(): Promise<void>;
}

export async function startServer(index: number, subject: string, stateEnv: Record<string, string>): Promise<Server> {
  const env = { ...(process.env as Record<string, string>), ...stateEnv, GDM_SUBJECT: subject };
  const client = new Client({ name: `fleet-${index}`, version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...NODE_ARGS, "serve"], env, stderr: process.env.GDM_FLEET_STDERR ? "inherit" : "ignore" }));
  return {
    index,
    subject,
    env,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
      return JSON.parse((r.content as { text: string }[])[0]!.text);
    },
    async cli(...args) {
      return (await run(process.execPath, [...NODE_ARGS, ...args], { env })).stdout;
    },
    close: () => client.close(),
  };
}
