/**
 * Demo: one allowed call, one denied call, then the log and ledger rows they left.
 *
 *   npm run demo                       everything in one process, no Docker
 *   docker compose run --rm demo       against the running compose stack
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { AuditStore } from '../audit.ts';
import { createOidcVerifier } from '../auth.ts';
import { loadConfig } from '../config.ts';
import { createGateway } from '../gateway.ts';
import { serve } from '../http.ts';
import { UpstreamPool } from '../upstreams.ts';
import { createDevIssuer, loadDevUsers } from './issuer.ts';
import { createSampleUpstream } from './upstream.ts';

const local = process.argv.includes('--local');
let gatewayUrl = process.env.GATEWAY_URL ?? 'http://localhost:8080';
let issuerUrl = process.env.ISSUER_URL ?? 'http://localhost:4002';
let jsonlPath: string | undefined;
const cleanup: Array<() => Promise<void> | void> = [];

if (local) {
  const ops = await serve(createSampleUpstream('ops', { token: 'dev-ops-secret' }).fetch);
  const finance = await serve(createSampleUpstream('finance', { token: 'dev-finance-secret' }).fetch);
  const issuerHolder: { fetch?: (r: Request) => Promise<Response> | Response } = {};
  const issuerHttp = await serve((r) => issuerHolder.fetch!(r));
  const issuer = await createDevIssuer({ issuerUrl: issuerHttp.url, audience: 'mcp-gateway', users: loadDevUsers('./config/dev-users.yaml') });
  issuerHolder.fetch = issuer.fetch;

  const config = loadConfig('./config/gateway.yaml', {
    ...process.env,
    UPSTREAM_OPS_URL: `${ops.url}/mcp`,
    UPSTREAM_FINANCE_URL: `${finance.url}/mcp`,
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'mcp-gateway-demo-'));
  jsonlPath = join(dataDir, 'requests.jsonl');
  const store = new AuditStore({ dbPath: join(dataDir, 'gateway.db'), jsonlPath });
  const upstreams = new UpstreamPool(config);
  const holder: { fetch?: (r: Request) => Promise<Response> | Response } = {};
  const gatewayHttp = await serve((r) => holder.fetch!(r));
  const gateway = createGateway({
    config,
    store,
    upstreams,
    publicUrl: gatewayHttp.url,
    issuer: issuer.issuerUrl,
    // Discovery over HTTP, exactly as against a hosted provider.
    verifier: createOidcVerifier({ issuer: issuer.issuerUrl, audience: 'mcp-gateway' }),
  });
  holder.fetch = gateway.fetch;
  gatewayUrl = gatewayHttp.url;
  issuerUrl = issuerHttp.url;
  cleanup.push(() => upstreams.close(), () => gateway.close(), () => gatewayHttp.close(), () => issuerHttp.close(), () => ops.close(), () => finance.close(), () => store.close());
}

const bold = (s: string): string => `\n\x1b[1m${s}\x1b[0m`;

async function login(username: string): Promise<string> {
  const response = await fetch(`${issuerUrl}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'password', username }),
  });
  if (!response.ok) throw new Error(`login as ${username} failed: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { access_token: string }).access_token;
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'demo', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), { authProvider: { token: async () => token } }));
  return client;
}

async function report(token: string, path: string): Promise<any> {
  const response = await fetch(`${gatewayUrl}${path}`, { headers: { authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
  return response.json();
}

try {
  console.log(bold('1. No token'));
  const anonymous = await fetch(`${gatewayUrl}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  console.log(`   POST /mcp -> ${anonymous.status}`);
  console.log(`   WWW-Authenticate: ${anonymous.headers.get('www-authenticate')}`);

  console.log(bold('2. alice (Engineering) logs in and lists tools'));
  const alice = await connect(await login('alice'));
  console.log(`   sees: ${(await alice.listTools()).tools.map((t) => t.name).join(', ')}`);

  console.log(bold('3. ALLOWED: alice calls ops__summarize'));
  const summary = await alice.callTool({
    name: 'ops__summarize',
    arguments: { text: 'The gateway checks who is calling, checks what their department may use, forwards the call, and writes down what happened and what it cost.' },
  });
  console.log(`   result: ${JSON.stringify(summary.content)}`);

  console.log(bold('4. bob (Finance) logs in and lists tools'));
  const bob = await connect(await login('bob'));
  console.log(`   sees: ${(await bob.listTools()).tools.map((t) => t.name).join(', ')}`);

  console.log(bold('5. DENIED: bob calls ops__delete_record'));
  try {
    await bob.callTool({ name: 'ops__delete_record', arguments: { id: '42' } });
    console.log('   UNEXPECTED: the call went through');
    process.exitCode = 1;
  } catch (error) {
    console.log(`   refused: ${(error as Error).message}`);
  }

  console.log(bold('6. bob asks for the usage report'));
  const bobReport = await fetch(`${gatewayUrl}/reports/usage`, { headers: { authorization: `Bearer ${await login('bob')}` } });
  console.log(`   GET /reports/usage -> ${bobReport.status}`);

  const carol = await login('carol');
  console.log(bold('7. Request log (carol, Platform, GET /reports/requests)'));
  const { requests } = await report(carol, '/reports/requests?limit=20');
  console.table(
    requests.reverse().map((r: any) => ({
      user: r.user ?? '-',
      department: r.department ?? '-',
      roles: r.roles.join(',') || '-',
      method: r.method,
      tool: r.tool ? `${r.server}__${r.tool}` : '-',
      outcome: r.outcome,
      latencyMs: r.latencyMs,
      costUsd: r.costUsd ?? '',
    })),
  );

  console.log(bold('8. Usage ledger by department (GET /reports/usage?group_by=department)'));
  console.table((await report(carol, '/reports/usage?group_by=department')).rows);
  console.log(bold('   ...and by user (group_by=user)'));
  console.table((await report(carol, '/reports/usage?group_by=user')).rows);

  if (jsonlPath) {
    console.log(bold('9. The same tool calls as raw JSONL log lines'));
    for (const line of readFileSync(jsonlPath, 'utf8').trim().split('\n')) {
      if (line.includes('"tools/call"')) console.log(`   ${line}`);
    }
  }
  await alice.close();
  await bob.close();
} finally {
  for (const fn of cleanup) await fn();
}
