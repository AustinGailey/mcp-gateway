import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import * as z from 'zod';

/** Separator between the upstream name and the upstream's own tool name. */
export const TOOL_SEPARATOR = '__';

const upstreamName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'upstream names are lowercase letters, digits and hyphens');

const ruleSchema = z.strictObject({
  server: z.string().min(1),
  tools: z.array(z.string().min(1)).min(1).default(['*']),
});

const roleSchema = z.strictObject({
  name: z.string().min(1),
  /** A caller holds this role when any of their IdP groups is listed here. */
  groups: z.array(z.string().min(1)).min(1),
  allow: z.array(ruleSchema).default([]),
  deny: z.array(ruleSchema).default([]),
  /** May read the usage and request reports. */
  reports: z.boolean().default(false),
});

const upstreamSchema = z.strictObject({
  url: z.url(),
  /** Static headers the gateway sends upstream, e.g. its own service credential. */
  headers: z.record(z.string(), z.string()).default({}),
  timeoutMs: z.number().int().positive().default(30_000),
});

const priceSchema = z.strictObject({
  perCallUsd: z.number().nonnegative().default(0),
  inputPer1kTokensUsd: z.number().nonnegative().default(0),
  outputPer1kTokensUsd: z.number().nonnegative().default(0),
});

const configSchema = z.strictObject({
  upstreams: z.record(upstreamName, upstreamSchema).refine((u) => Object.keys(u).length > 0, {
    message: 'at least one upstream is required',
  }),
  roles: z.array(roleSchema).default([]),
  pricing: z
    .strictObject({
      default: priceSchema.default({ perCallUsd: 0, inputPer1kTokensUsd: 0, outputPer1kTokensUsd: 0 }),
      /** Keyed by gateway tool name (`<upstream>__<tool>`); `*` globs allowed. */
      tools: z.record(z.string(), priceSchema).default({}),
    })
    .default({ default: { perCallUsd: 0, inputPer1kTokensUsd: 0, outputPer1kTokensUsd: 0 }, tools: {} }),
  toolCacheTtlSeconds: z.number().nonnegative().default(30),
});

export type GatewayConfig = z.infer<typeof configSchema>;
export type Role = z.infer<typeof roleSchema>;
export type Rule = z.infer<typeof ruleSchema>;
export type Price = z.infer<typeof priceSchema>;
export type UpstreamConfig = z.infer<typeof upstreamSchema>;

/**
 * Replace `${VAR}` and `${VAR:-fallback}` with environment values. A variable
 * with no value and no fallback is an error: a config that silently loses a
 * credential or URL is worse than one that refuses to start.
 */
export function interpolateEnv(text: string, env: Record<string, string | undefined> = process.env): string {
  return text.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_match, name: string, fallback?: string) => {
    const value = env[name];
    if (value !== undefined && value !== '') return value;
    if (fallback !== undefined) return fallback;
    throw new Error(`config references \${${name}} but it is not set`);
  });
}

export function parseConfig(text: string, env: Record<string, string | undefined> = process.env): GatewayConfig {
  // Parse first, interpolate string leaves second: an environment value can
  // then never change the structure of the policy.
  const raw: unknown = parse(text);
  const result = configSchema.safeParse(mapStrings(raw, (s) => interpolateEnv(s, env)));
  if (!result.success) {
    throw new Error(`invalid gateway config:\n${z.prettifyError(result.error)}`);
  }
  const config = result.data;
  for (const role of config.roles) {
    for (const rule of [...role.allow, ...role.deny]) {
      if (rule.server !== '*' && !(rule.server in config.upstreams)) {
        throw new Error(`invalid gateway config: role "${role.name}" references unknown upstream "${rule.server}"`);
      }
    }
  }
  return config;
}

export function loadConfig(path: string, env: Record<string, string | undefined> = process.env): GatewayConfig {
  return parseConfig(readFileSync(path, 'utf8'), env);
}

function mapStrings(value: unknown, fn: (s: string) => string): unknown {
  if (typeof value === 'string') return fn(value);
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)]));
  }
  return value;
}

/** Match a name against a pattern where `*` stands for any run of characters. */
export function globMatch(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  const source = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(value);
}
