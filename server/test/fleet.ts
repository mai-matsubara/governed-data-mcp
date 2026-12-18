/**
 * Several server processes, as replicas behind a load balancer would be: each a real `gdm serve`
 * process with its own MCP connection, all for the same people. `stateEnv(i)` decides where
 * server i keeps its state.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ROOT } from "./helpers.js";

const CLI = join(ROOT, "server", "dist", "src", "cli.js");
const NODE_ARGS = ["--disable-warning=ExperimentalWarning", CLI];
const run = promisify(execFile);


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
  const transport = new StdioClientTransport({ command: process.execPath, args: [...NODE_ARGS, "serve"], env, stderr: "pipe" });
  // Keep the end of the server's stderr, so a server that dies says why in the test's error.
  let stderr = "";
  transport.stderr?.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-2000);
    if (process.env.GDM_FLEET_STDERR) process.stderr.write(d);
  });
  const explain = (e: unknown) => new Error(`${(e as Error).message}; server ${index} (${subject}) stderr: ${stderr.trim() || "(empty)"}`);
  await client.connect(transport).catch((e) => {
    throw explain(e);
  });
  return {
    index,
    subject,
    env,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args }).catch((e) => {
        throw explain(e);
      });
      return JSON.parse((r.content as { text: string }[])[0]!.text);
    },
    async cli(...args) {
      return (await run(process.execPath, [...NODE_ARGS, ...args], { env })).stdout;
    },
    close: () => client.close(),
  };
}
