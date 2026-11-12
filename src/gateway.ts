import { randomUUID } from 'node:crypto';
import {
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  ProtocolError,
  ProtocolErrorCode,
  requireBearerAuth,
  Server,
  TRACEPARENT_META_KEY,
  type CallToolResult,
  type OAuthTokenVerifier,
  type Tool,
} from '@modelcontextprotocol/server';
import { context, propagation, SpanKind, SpanStatusCode, trace, type Context, type Tracer } from '@opentelemetry/api';
import { AuditStore, costOf, priceFor, readUsage, type AuditEntry, type GroupBy, type Outcome } from './audit.ts';
import { identityOf } from './auth.ts';
import type { GatewayConfig } from './config.ts';
import { json, type FetchHandler } from './http.ts';
import { Policy, type Identity } from './policy.ts';
import { isProtocolError, joinToolName, splitToolName, type Upstreams } from './upstreams.ts';

export interface GatewayOptions {
  config: GatewayConfig;
  verifier: OAuthTokenVerifier;
  store: AuditStore;
  upstreams: Upstreams;
  /** The URL clients use to reach this gateway, e.g. `https://mcp.example.com`. */
  publicUrl: string;
  /** The OIDC issuer, advertised to clients as the authorization server. */
  issuer: string;
  tracer?: Tracer;
  /** Browser origins allowed to call the gateway. Requests with any other `Origin` are refused. */
  allowedOrigins?: string[];
  log?: (message: string) => void;
}

export interface Gateway {
  fetch: FetchHandler;
  close(): Promise<void>;
}

/**
 * The answer for both "no such tool" and "you may not call this tool". Using
 * one message keeps a caller from mapping out tools they cannot see; the
 * request log records which of the two it was.
 */
const REFUSAL = 'Tool not found or not permitted';

export function createGateway(options: GatewayOptions): Gateway {
  const { config, store, upstreams } = options;
  const policy = Policy.fromConfig(config);
  const tracer = options.tracer ?? trace.getTracer('mcp-gateway');
  const log = options.log ?? (() => {});
  const allowedOrigins = new Set(options.allowedOrigins ?? []);

  const mcpUrl = new URL('/mcp', options.publicUrl);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(mcpUrl);
  const resourceMetadataPath = new URL(resourceMetadataUrl).pathname;
  const authenticate = requireBearerAuth({ verifier: options.verifier, resourceMetadataUrl });

  // RFC 9728: tells an MCP client which authorization server to log in at.
  const protectedResourceMetadata = {
    resource: mcpUrl.href,
    authorization_servers: [options.issuer],
    bearer_methods_supported: ['header'],
    resource_name: 'MCP Gateway',
  };

  const record = (entry: Omit<AuditEntry, 'ts' | 'requestId'> & { requestId?: string }): void => {
    try {
      store.record({ ts: new Date().toISOString(), requestId: entry.requestId ?? randomUUID(), ...entry });
    } catch (error) {
      // Fail closed: if a request cannot be written to the log, the caller
      // gets an error instead of an unrecorded answer.
      log(`audit write failed: ${(error as Error).message}`);
      throw error;
    }
  };

  /** A fresh MCP server per request, bound to one verified caller. */
  const buildServer = (identity: Identity, parent: Context): Server => {
    const roles = policy.roleNames(identity);
    const who = {
      user: identity.user,
      email: identity.email,
      department: identity.department,
      roles,
      clientId: identity.clientId,
    };
    const server = new Server({ name: 'mcp-gateway', version: '0.1.0' }, { capabilities: { tools: {} } });

    server.setRequestHandler('tools/list', async () => {
      const started = performance.now();
      const all = await upstreams.listTools();
      const tools: Tool[] = all
        .filter(({ server: s, tool }) => policy.check(identity, s, tool.name).allowed)
        .map(({ server: s, tool }) => ({ ...tool, name: joinToolName(s, tool.name) }));
      record({
        ...who,
        method: 'tools/list',
        server: null,
        tool: null,
        outcome: 'allowed',
        reason: `${tools.length} of ${all.length} tools visible`,
        latencyMs: elapsed(started),
      });
      return { tools };
    });

    server.setRequestHandler('tools/call', async (request) => {
      const gatewayName = request.params.name;
      const target = splitToolName(gatewayName);
      const args = request.params.arguments;
      const argBytes = args ? Buffer.byteLength(JSON.stringify(args)) : 0;

      return tracer.startActiveSpan(
        `tools/call ${gatewayName}`,
        {
          kind: SpanKind.SERVER,
          attributes: {
            'mcp.method.name': 'tools/call',
            'gen_ai.operation.name': 'execute_tool',
            'gen_ai.tool.name': gatewayName,
            'enduser.id': identity.user,
            'gateway.department': identity.department,
            'gateway.roles': roles,
            'gateway.upstream': target?.server ?? '',
          },
        },
        parent,
        async (span): Promise<CallToolResult> => {
          const started = performance.now();
          const requestId = randomUUID();
          const spanContext = span.spanContext();
          const traceId = trace.isSpanContextValid(spanContext) ? spanContext.traceId : undefined;

          const finish = (outcome: Outcome, reason: string | undefined, extra: Partial<AuditEntry> = {}): void => {
            span.setAttribute('gateway.outcome', outcome);
            if (extra.costUsd !== undefined) span.setAttribute('gateway.cost_usd', extra.costUsd);
            if (outcome !== 'allowed') span.setStatus({ code: SpanStatusCode.ERROR, message: reason ?? outcome });
            span.end();
            record({
              ...who,
              requestId,
              traceId,
              method: 'tools/call',
              server: target?.server ?? null,
              tool: target?.tool ?? gatewayName,
              outcome,
              reason,
              latencyMs: elapsed(started),
              argBytes,
              ...extra,
            });
          };

          if (!target || !upstreams.has(target.server)) {
            finish('not_found', 'no such upstream');
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, REFUSAL);
          }

          const decision = policy.check(identity, target.server, target.tool);
          if (!decision.allowed) {
            finish('denied', decision.reason);
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, REFUSAL);
          }

          let result: CallToolResult;
          try {
            result = await upstreams.callTool(target.server, target.tool, args, {
              // Lets the upstream join the same trace.
              ...(traceId ? { [TRACEPARENT_META_KEY]: `00-${traceId}-${spanContext.spanId}-0${spanContext.traceFlags & 1}` } : {}),
            });
          } catch (error) {
            const message = (error as Error).message;
            span.recordException(error as Error);
            if (isProtocolError(error)) {
              // The upstream answered with a JSON-RPC error; pass it through.
              finish('tool_error', message, { costUsd: 0 });
              throw new ProtocolError(error.code, message);
            }
            finish('upstream_error', message, { costUsd: 0 });
            throw new ProtocolError(ProtocolErrorCode.InternalError, `Upstream "${target.server}" is unavailable`);
          }

          const usage = readUsage(result._meta);
          const costUsd = costOf(priceFor(config, gatewayName), usage);
          finish(result.isError ? 'tool_error' : 'allowed', result.isError ? 'tool reported an error' : decision.reason, {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            costUsd,
          });
          return result;
        },
      );
    });

    return server;
  };

  const mcp = createMcpHandler(
    ({ authInfo, requestInfo }) => {
      const identity = identityOf(authInfo);
      // Unreachable through `fetch` below, which authenticates first. Kept so
      // that no future route can serve MCP to an unverified caller.
      if (!identity) throw new Error('unauthenticated request reached the MCP handler');
      const carrier = requestInfo ? Object.fromEntries(requestInfo.headers) : {};
      return buildServer(identity, propagation.extract(context.active(), carrier));
    },
    { onerror: (error) => log(`mcp: ${error.message}`) },
  );

  const fetch: FetchHandler = async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/healthz') return json({ status: 'ok' });

    const origin = request.headers.get('origin');
    if (origin && !allowedOrigins.has(origin)) return json({ error: 'origin not allowed' }, 403);

    if (path === resourceMetadataPath || path === '/.well-known/oauth-protected-resource') {
      if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405, { allow: 'GET' });
      return json(protectedResourceMetadata, 200, { 'cache-control': 'public, max-age=300' });
    }

    const isMcp = path === '/mcp';
    const isReport = path === '/reports/usage' || path === '/reports/requests';
    if (!isMcp && !isReport) return json({ error: 'not found' }, 404);

    const started = performance.now();
    const auth = await authenticate(request);
    if (auth instanceof Response) {
      if (auth.status === 401) {
        record({
          method: isMcp ? 'mcp' : `GET ${path}`,
          user: null,
          department: null,
          roles: [],
          server: null,
          tool: null,
          outcome: 'unauthenticated',
          reason: request.headers.has('authorization') ? 'invalid token' : 'no token',
          latencyMs: elapsed(started),
        });
      }
      return auth;
    }

    if (isMcp) return mcp.fetch(request, { authInfo: auth });

    // Reports: read-only, and only for roles that are granted them.
    if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405, { allow: 'GET' });
    const identity = identityOf(auth)!;
    if (!policy.canReadReports(identity)) {
      record({
        user: identity.user,
        email: identity.email,
        department: identity.department,
        roles: policy.roleNames(identity),
        clientId: identity.clientId,
        method: `GET ${path}`,
        server: null,
        tool: null,
        outcome: 'denied',
        reason: 'no role grants reports',
        latencyMs: elapsed(started),
      });
      return json({ error: 'forbidden' }, 403);
    }

    if (path === '/reports/requests') {
      const limit = Number(url.searchParams.get('limit') ?? 50);
      return json({ requests: store.recent(Number.isFinite(limit) ? limit : 50) });
    }

    const groupBy = (url.searchParams.get('group_by') ?? 'department') as GroupBy;
    if (!['user', 'department', 'tool'].includes(groupBy)) {
      return json({ error: 'group_by must be user, department or tool' }, 400);
    }
    const day = /^\d{4}-\d{2}-\d{2}$/;
    const since = url.searchParams.get('since') ?? undefined;
    const until = url.searchParams.get('until') ?? undefined;
    if ((since && !day.test(since)) || (until && !day.test(until))) {
      return json({ error: 'since and until must be YYYY-MM-DD' }, 400);
    }
    const rows = store.usage({ groupBy, since, until });
    return json({
      groupBy,
      since: since ?? null,
      until: until ?? null,
      rows,
      totals: {
        calls: sum(rows.map((r) => r.calls)),
        denied: sum(rows.map((r) => r.denied)),
        errors: sum(rows.map((r) => r.errors)),
        costUsd: Math.round(sum(rows.map((r) => r.costUsd)) * 1e6) / 1e6,
      },
    });
  };

  return { fetch, close: () => mcp.close() };
}

const elapsed = (started: number): number => Math.round((performance.now() - started) * 100) / 100;
const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);
