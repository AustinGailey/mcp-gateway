import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { globMatch, type GatewayConfig, type Price } from './config.ts';

export type Outcome =
  | 'allowed' // forwarded and the upstream answered
  | 'denied' // refused by policy; nothing was forwarded
  | 'tool_error' // forwarded; the tool reported a failure (isError)
  | 'upstream_error' // forwarded; the upstream failed or timed out
  | 'not_found' // no such upstream or tool
  | 'unauthenticated'; // no valid token

export interface AuditEntry {
  ts: string;
  requestId: string;
  traceId?: string;
  method: string;
  user: string | null;
  email?: string;
  department: string | null;
  roles: string[];
  clientId?: string;
  server: string | null;
  tool: string | null;
  outcome: Outcome;
  reason?: string;
  latencyMs: number;
  /** Size of the call arguments. The arguments themselves are never stored. */
  argBytes?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  /** A cost the upstream measured itself; takes precedence over configured prices. */
  costUsd?: number;
}

/** The `_meta` key an upstream uses to report what a call consumed. */
export const USAGE_META_KEY = 'dev.mcp-gateway/usage';

export function readUsage(meta: unknown): Usage {
  const raw = (meta as Record<string, unknown> | undefined)?.[USAGE_META_KEY];
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  return { inputTokens: num(r.inputTokens), outputTokens: num(r.outputTokens), costUsd: num(r.costUsd) };
}

export function priceFor(config: GatewayConfig, gatewayToolName: string): Price {
  const exact = config.pricing.tools[gatewayToolName];
  if (exact) return exact;
  for (const [pattern, price] of Object.entries(config.pricing.tools)) {
    if (globMatch(pattern, gatewayToolName)) return price;
  }
  return config.pricing.default;
}

export function costOf(price: Price, usage: Usage): number {
  if (usage.costUsd !== undefined) return round(usage.costUsd);
  return round(
    price.perCallUsd +
      ((usage.inputTokens ?? 0) / 1000) * price.inputPer1kTokensUsd +
      ((usage.outputTokens ?? 0) / 1000) * price.outputPer1kTokensUsd,
  );
}

const round = (n: number): number => Math.round(n * 1e6) / 1e6;

export type GroupBy = 'user' | 'department' | 'tool';

export interface UsageRow {
  key: string;
  calls: number;
  allowed: number;
  denied: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface AuditStoreOptions {
  /** SQLite database path, or `:memory:`. */
  dbPath: string;
  /** Append-only JSON Lines log. Omit to skip the file. */
  jsonlPath?: string;
}

/**
 * The request log and the usage ledger.
 *
 * Every request is appended to a JSONL file (easy to ship to a log pipeline)
 * and inserted into SQLite. Tool calls also update `ledger`, one row per day,
 * user, department, upstream and tool, which is what the reports read.
 */
export class AuditStore {
  private readonly db: DatabaseSync;
  private readonly jsonlPath?: string;

  constructor(options: AuditStoreOptions) {
    if (options.dbPath !== ':memory:') mkdirSync(dirname(options.dbPath), { recursive: true });
    if (options.jsonlPath) mkdirSync(dirname(options.jsonlPath), { recursive: true });
    this.jsonlPath = options.jsonlPath;
    this.db = new DatabaseSync(options.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        request_id TEXT NOT NULL,
        trace_id TEXT,
        method TEXT NOT NULL,
        user TEXT,
        email TEXT,
        department TEXT,
        roles TEXT NOT NULL,
        client_id TEXT,
        server TEXT,
        tool TEXT,
        outcome TEXT NOT NULL,
        reason TEXT,
        latency_ms REAL NOT NULL,
        arg_bytes INTEGER,
        input_tokens INTEGER,
        output_tokens INTEGER,
        cost_usd REAL
      );
      CREATE INDEX IF NOT EXISTS requests_ts ON requests (ts);
      CREATE TABLE IF NOT EXISTS ledger (
        day TEXT NOT NULL,
        user TEXT NOT NULL,
        department TEXT NOT NULL,
        server TEXT NOT NULL,
        tool TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        allowed INTEGER NOT NULL DEFAULT 0,
        denied INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (day, user, department, server, tool)
      );
    `);
  }

  record(entry: AuditEntry): void {
    if (this.jsonlPath) appendFileSync(this.jsonlPath, `${JSON.stringify(entry)}\n`);

    this.db
      .prepare(
        `INSERT INTO requests (ts, request_id, trace_id, method, user, email, department, roles, client_id, server, tool,
           outcome, reason, latency_ms, arg_bytes, input_tokens, output_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.ts,
        entry.requestId,
        entry.traceId ?? null,
        entry.method,
        entry.user,
        entry.email ?? null,
        entry.department,
        entry.roles.join(','),
        entry.clientId ?? null,
        entry.server,
        entry.tool,
        entry.outcome,
        entry.reason ?? null,
        entry.latencyMs,
        entry.argBytes ?? null,
        entry.inputTokens ?? null,
        entry.outputTokens ?? null,
        entry.costUsd ?? null,
      );

    if (entry.method !== 'tools/call' || !entry.user) return;
    const allowed = entry.outcome === 'allowed' ? 1 : 0;
    const denied = entry.outcome === 'denied' || entry.outcome === 'not_found' ? 1 : 0;
    const errors = entry.outcome === 'tool_error' || entry.outcome === 'upstream_error' ? 1 : 0;
    this.db
      .prepare(
        `INSERT INTO ledger (day, user, department, server, tool, calls, allowed, denied, errors, input_tokens, output_tokens, cost_usd)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (day, user, department, server, tool) DO UPDATE SET
           calls = calls + 1,
           allowed = allowed + excluded.allowed,
           denied = denied + excluded.denied,
           errors = errors + excluded.errors,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cost_usd = cost_usd + excluded.cost_usd`,
      )
      .run(
        entry.ts.slice(0, 10),
        entry.user,
        entry.department ?? 'unassigned',
        entry.server ?? '-',
        entry.tool ?? '-',
        allowed,
        denied,
        errors,
        entry.inputTokens ?? 0,
        entry.outputTokens ?? 0,
        entry.costUsd ?? 0,
      );
  }

  /** Aggregate the ledger. `since` and `until` are inclusive `YYYY-MM-DD` days. */
  usage(options: { groupBy: GroupBy; since?: string; until?: string }): UsageRow[] {
    const column = { user: 'user', department: 'department', tool: "server || '__' || tool" }[options.groupBy];
    const rows = this.db
      .prepare(
        `SELECT ${column} AS key, SUM(calls) AS calls, SUM(allowed) AS allowed, SUM(denied) AS denied, SUM(errors) AS errors,
                SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens, ROUND(SUM(cost_usd), 6) AS costUsd
         FROM ledger WHERE day >= ? AND day <= ? GROUP BY key ORDER BY costUsd DESC, calls DESC, key ASC`,
      )
      .all(options.since ?? '0000-00-00', options.until ?? '9999-12-31');
    return rows as unknown as UsageRow[];
  }

  /** Most recent request-log rows, newest first. */
  recent(limit = 50): AuditEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM requests ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 1000))) as Record<string, unknown>[];
    return rows.map((r) => ({
      ts: r.ts as string,
      requestId: r.request_id as string,
      traceId: (r.trace_id as string | null) ?? undefined,
      method: r.method as string,
      user: r.user as string | null,
      email: (r.email as string | null) ?? undefined,
      department: r.department as string | null,
      roles: (r.roles as string) ? (r.roles as string).split(',') : [],
      clientId: (r.client_id as string | null) ?? undefined,
      server: r.server as string | null,
      tool: r.tool as string | null,
      outcome: r.outcome as Outcome,
      reason: (r.reason as string | null) ?? undefined,
      latencyMs: r.latency_ms as number,
      argBytes: (r.arg_bytes as number | null) ?? undefined,
      inputTokens: (r.input_tokens as number | null) ?? undefined,
      outputTokens: (r.output_tokens as number | null) ?? undefined,
      costUsd: (r.cost_usd as number | null) ?? undefined,
    }));
  }

  close(): void {
    this.db.close();
  }
}
