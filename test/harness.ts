import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-node';
import { createLocalJWKSet } from 'jose';
import { AuditStore } from '../src/audit.ts';
import { createOidcVerifier } from '../src/auth.ts';
import { parseConfig, type GatewayConfig } from '../src/config.ts';
import { createDevIssuer, type DevIssuer } from '../src/dev/issuer.ts';
import { createSampleUpstream, type SampleUpstream } from '../src/dev/upstream.ts';
import { createGateway } from '../src/gateway.ts';
import { serve, type Listening } from '../src/http.ts';
import { startTelemetry } from '../src/telemetry.ts';
import { UpstreamPool } from '../src/upstreams.ts';

export const ISSUER = 'https://issuer.test';
export const AUDIENCE = 'mcp-gateway';

export const USERS = {
  alice: { email: 'alice@example.com', department: 'Engineering', groups: ['engineering'] },
  bob: { email: 'bob@example.com', department: 'Finance', groups: ['finance'] },
  carol: { email: 'carol@example.com', department: 'Platform', groups: ['platform-admins'] },
  dave: { email: 'dave@example.com', department: 'Sales', groups: ['sales'] },
  erin: { email: 'erin@example.com', department: 'Engineering', groups: ['engineering', 'finance'] },
};

export const CONFIG_YAML = `
upstreams:
  ops:
    url: \${OPS_URL}
    headers: { Authorization: "Bearer ops-secret" }
  finance:
    url: \${FINANCE_URL}
    headers: { Authorization: "Bearer finance-secret" }
roles:
  - name: engineer
    groups: [engineering]
    allow: [{ server: ops, tools: ["*"] }]
    deny: [{ server: ops, tools: [delete_record] }]
  - name: finance-analyst
    groups: [finance]
    allow:
      - { server: finance, tools: [list_invoices, get_invoice] }
      - { server: ops, tools: [summarize] }
  - name: platform-admin
    groups: [platform-admins]
    reports: true
    allow: [{ server: "*", tools: ["*"] }]
pricing:
  tools:
    ops__summarize: { perCallUsd: 0.001, inputPer1kTokensUsd: 0.003, outputPer1kTokensUsd: 0.015 }
    finance__*: { perCallUsd: 0.0005 }
toolCacheTtlSeconds: 0
`;

// One tracer provider per test process: the OpenTelemetry API keeps a single global one.
export const spans = new InMemorySpanExporter();
const telemetry = startTelemetry({ exporter: spans });

export interface Harness {
  url: string;
  issuer: DevIssuer;
  ops: SampleUpstream;
  finance: SampleUpstream;
  store: AuditStore;
  config: GatewayConfig;
  jsonlPath: string;
  token(user: keyof typeof USERS): Promise<string>;
  client(user: keyof typeof USERS, options?: { legacy?: boolean }): Promise<Client>;
  get(path: string, token?: string): Promise<Response>;
  stop(): Promise<void>;
}

export async function startHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-gateway-test-'));
  const ops = createSampleUpstream('ops', { token: 'ops-secret' });
  const finance = createSampleUpstream('finance', { token: 'finance-secret' });
  const opsHttp = await serve(ops.fetch);
  const financeHttp = await serve(finance.fetch);
  const issuer = await createDevIssuer({ issuerUrl: ISSUER, audience: AUDIENCE, users: USERS });

  const config = parseConfig(CONFIG_YAML, { OPS_URL: `${opsHttp.url}/mcp`, FINANCE_URL: `${financeHttp.url}/mcp` });
  const jsonlPath = join(dir, 'requests.jsonl');
  const store = new AuditStore({ dbPath: join(dir, 'gateway.db'), jsonlPath });
  const upstreams = new UpstreamPool(config);

  const holder: { fetch?: (r: Request) => Promise<Response> | Response } = {};
  const http: Listening = await serve((r) => holder.fetch!(r));
  const gateway = createGateway({
    config,
    store,
    upstreams,
    publicUrl: http.url,
    issuer: ISSUER,
    tracer: telemetry.tracer,
    allowedOrigins: ['https://app.example.com'],
    verifier: createOidcVerifier({ issuer: ISSUER, audience: AUDIENCE, keys: createLocalJWKSet(issuer.jwks) }),
  });
  holder.fetch = gateway.fetch;

  const clients: Client[] = [];
  const token: Harness['token'] = (user) => issuer.mint(user);

  return {
    url: http.url,
    issuer,
    ops,
    finance,
    store,
    config,
    jsonlPath,
    token,
    async client(user, options = {}) {
      const bearer = await token(user);
      const client = new Client(
        { name: 'test', version: '0.0.0' },
        options.legacy ? {} : { versionNegotiation: { mode: 'auto' } },
      );
      await client.connect(new StreamableHTTPClientTransport(new URL(`${http.url}/mcp`), { authProvider: { token: async () => bearer } }));
      clients.push(client);
      return client;
    },
    get: (path, bearer) => fetch(`${http.url}${path}`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} }),
    async stop() {
      await Promise.all(clients.map((c) => c.close().catch(() => {})));
      await upstreams.close();
      await gateway.close();
      await Promise.all([http.close(), opsHttp.close(), financeHttp.close()]);
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const toolNames = async (client: Client): Promise<string[]> => (await client.listTools()).tools.map((t) => t.name).sort();
