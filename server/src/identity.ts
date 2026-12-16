import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { Policy, Principal } from "./policy.js";

const PrincipalsSchema = z
  .object({
    principals: z.record(
      z.string(),
      z.object({ role: z.string(), attributes: z.record(z.string(), z.string()).default({}) }).strict(),
    ),
  })
  .strict();

export type Directory = Map<string, Principal>;

/** The example people directory (config/principals.yaml). */
export function loadDirectory(path: string, policy: Policy): Directory {
  const raw = PrincipalsSchema.parse(parseYaml(readFileSync(path, "utf8")));
  const out: Directory = new Map();
  for (const [subject, v] of Object.entries(raw.principals)) {
    if (!policy.roles[v.role]) throw new Error(`principal ${subject}: unknown role ${v.role}`);
    out.set(subject, { subject, role: v.role, attributes: v.attributes });
  }
  return out;
}

export function lookupPrincipal(dir: Directory, subject: string | undefined): Principal {
  if (!subject) throw new Error("no identity: set GDM_SUBJECT to one of the subjects in config/principals.yaml");
  const p = dir.get(subject);
  if (!p) throw new Error(`unknown subject ${subject}; known: ${[...dir.keys()].join(", ")}`);
  return p;
}
