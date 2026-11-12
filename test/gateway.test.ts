import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spans, startHarness, toolNames, type Harness } from './harness.ts';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.stop());
beforeEach(() => {
  h.ops.calls.length = 0;
  h.finance.calls.length = 0;
  spans.reset();
});

const lastCall = () => h.store.recent(20).find((r) => r.method === 'tools/call')!;

describe('tools/list is filtered by role', () => {
  it('shows an engineer the ops tools except the denied one', async () => {
    expect(await toolNames(await h.client('alice'))).toEqual(['ops__echo', 'ops__get_weather', 'ops__summarize']);
  });

  it('shows a finance analyst the read-only finance tools and one ops tool', async () => {
    expect(await toolNames(await h.client('bob'))).toEqual(['finance__get_invoice', 'finance__list_invoices', 'ops__summarize']);
  });

  it('shows an admin everything from every upstream', async () => {
    expect(await toolNames(await h.client('carol'))).toEqual([
      'finance__get_invoice',
      'finance__list_invoices',
      'finance__refund_invoice',
      'ops__delete_record',
      'ops__echo',
      'ops__get_weather',
      'ops__summarize',
    ]);
  });

  it('shows nothing to a caller whose groups match no role', async () => {
    expect(await toolNames(await h.client('dave'))).toEqual([]);
  });

  it('passes the upstream schema and description through unchanged', async () => {
    const { tools } = await (await h.client('alice')).listTools();
    const echo = tools.find((t) => t.name === 'ops__echo')!;
    expect(echo.description).toBe('Return the message unchanged');
    expect(echo.inputSchema).toMatchObject({ type: 'object', required: ['message'] });
  });
});

describe('tools/call is enforced by role', () => {
  it('forwards an allowed call and returns the upstream result', async () => {
    const result = await (await h.client('alice')).callTool({ name: 'ops__echo', arguments: { message: 'hello' } });
    expect(result.content).toEqual([{ type: 'text', text: 'hello' }]);
    expect(h.ops.calls).toEqual(['echo']);
  });

  it('refuses a tool that is explicitly denied, without touching the upstream', async () => {
    const client = await h.client('alice');
    await expect(client.callTool({ name: 'ops__delete_record', arguments: { id: '1' } })).rejects.toThrow('Tool not found or not permitted');
    expect(h.ops.calls).toEqual([]);
    expect(lastCall()).toMatchObject({ user: 'alice', tool: 'delete_record', outcome: 'denied', reason: 'denied by role "engineer"' });
  });

  it('refuses a tool on an upstream the role has no access to', async () => {
    const client = await h.client('alice');
    await expect(client.callTool({ name: 'finance__list_invoices' })).rejects.toThrow('Tool not found or not permitted');
    expect(h.finance.calls).toEqual([]);
  });

  it('refuses a tool that no allow rule covers', async () => {
    const client = await h.client('bob');
    await expect(client.callTool({ name: 'finance__refund_invoice', arguments: { id: 'INV-1001' } })).rejects.toThrow(/not permitted/);
    expect(h.finance.calls).toEqual([]);
  });

  it('refuses every call from a caller with no role', async () => {
    await expect((await h.client('dave')).callTool({ name: 'ops__echo', arguments: { message: 'x' } })).rejects.toThrow(/not permitted/);
    expect(h.ops.calls).toEqual([]);
  });

  it('answers an unknown tool the same way as a forbidden one', async () => {
    const client = await h.client('carol');
    await expect(client.callTool({ name: 'nope__whatever' })).rejects.toThrow('Tool not found or not permitted');
    await expect(client.callTool({ name: 'no-separator' })).rejects.toThrow('Tool not found or not permitted');
    expect(lastCall().outcome).toBe('not_found');
  });

  it('lets a caller with two roles use both, and still honours a deny', async () => {
    const client = await h.client('erin');
    await client.callTool({ name: 'ops__echo', arguments: { message: 'x' } });
    await client.callTool({ name: 'finance__list_invoices' });
    await expect(client.callTool({ name: 'ops__delete_record', arguments: { id: '1' } })).rejects.toThrow(/not permitted/);
    expect(h.ops.calls).toEqual(['echo']);
    expect(h.finance.calls).toEqual(['list_invoices']);
  });

  it('serves clients that speak the 2025 protocol revision too', async () => {
    const client = await h.client('alice', { legacy: true });
    expect(await toolNames(client)).toEqual(['ops__echo', 'ops__get_weather', 'ops__summarize']);
    const result = await client.callTool({ name: 'ops__echo', arguments: { message: 'legacy' } });
    expect(result.content).toEqual([{ type: 'text', text: 'legacy' }]);
    await expect(client.callTool({ name: 'ops__delete_record', arguments: { id: '1' } })).rejects.toThrow(/not permitted/);
  });

  it('passes a tool-level failure through and logs it as an error', async () => {
    const result = await (await h.client('bob')).callTool({ name: 'finance__get_invoice', arguments: { id: 'INV-0' } });
    expect(result.isError).toBe(true);
    expect(lastCall()).toMatchObject({ outcome: 'tool_error', server: 'finance', tool: 'get_invoice' });
  });
});

describe('request log', () => {
  it('records who, role, tool, latency and outcome for an allowed call', async () => {
    await (await h.client('alice')).callTool({ name: 'ops__echo', arguments: { message: 'secret-payload' } });
    const row = lastCall();
    expect(row).toMatchObject({
      user: 'alice',
      email: 'alice@example.com',
      department: 'Engineering',
      roles: ['engineer'],
      clientId: 'dev-client',
      method: 'tools/call',
      server: 'ops',
      tool: 'echo',
      outcome: 'allowed',
    });
    expect(row.latencyMs).toBeGreaterThan(0);
    expect(row.argBytes).toBe(JSON.stringify({ message: 'secret-payload' }).length);
    expect(new Date(row.ts).getTime()).toBeGreaterThan(Date.now() - 10_000);
  });

  it('writes the same entry to the JSONL file, and never the arguments', async () => {
    await (await h.client('bob')).callTool({ name: 'ops__summarize', arguments: { text: 'secret-payload one two three' } });
    await expect((await h.client('bob')).callTool({ name: 'ops__delete_record', arguments: { id: 'secret-id' } })).rejects.toThrow();

    const raw = readFileSync(h.jsonlPath, 'utf8');
    const lines = raw.trim().split('\n').map((l) => JSON.parse(l));
    const [allowed, denied] = lines.filter((l) => l.user === 'bob' && l.method === 'tools/call').slice(-2);
    expect(allowed).toMatchObject({ roles: ['finance-analyst'], server: 'ops', tool: 'summarize', outcome: 'allowed' });
    expect(denied).toMatchObject({ roles: ['finance-analyst'], server: 'ops', tool: 'delete_record', outcome: 'denied' });
    expect(typeof allowed.latencyMs).toBe('number');
    expect(raw).not.toContain('secret-payload');
    expect(raw).not.toContain('secret-id');
  });

  it('logs tools/list with how many tools were visible', async () => {
    await (await h.client('bob')).listTools();
    const row = h.store.recent(5).find((r) => r.method === 'tools/list')!;
    expect(row).toMatchObject({ user: 'bob', outcome: 'allowed', reason: '3 of 7 tools visible' });
  });
});

describe('usage and cost ledger', () => {
  it('prices a call from the token usage the tool reports', async () => {
    const text = 'word '.repeat(100).trim();
    await (await h.client('alice')).callTool({ name: 'ops__summarize', arguments: { text } });
    const row = lastCall();
    expect(row.inputTokens).toBe(Math.ceil(text.length / 4));
    expect(row.outputTokens).toBeGreaterThan(0);
    const expected = 0.001 + (row.inputTokens! / 1000) * 0.003 + (row.outputTokens! / 1000) * 0.015;
    expect(row.costUsd).toBeCloseTo(expected, 6);
  });

  it('aggregates calls, denials and cost per user, department and tool', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const before = {
      user: h.store.usage({ groupBy: 'user' }),
      department: h.store.usage({ groupBy: 'department' }),
      tool: h.store.usage({ groupBy: 'tool' }),
    };
    const pick = (rows: typeof before.user, key: string) =>
      rows.find((r) => r.key === key) ?? { calls: 0, allowed: 0, denied: 0, errors: 0, costUsd: 0 };

    const bob = await h.client('bob');
    await bob.callTool({ name: 'finance__list_invoices' });
    await bob.callTool({ name: 'finance__list_invoices' });
    await expect(bob.callTool({ name: 'finance__refund_invoice', arguments: { id: 'INV-1001' } })).rejects.toThrow();

    const user = pick(h.store.usage({ groupBy: 'user', since: day, until: day }), 'bob');
    const was = pick(before.user, 'bob');
    expect(user.calls - was.calls).toBe(3);
    expect(user.allowed - was.allowed).toBe(2);
    expect(user.denied - was.denied).toBe(1);
    expect(user.costUsd - was.costUsd).toBeCloseTo(0.001, 6); // two calls at 0.0005; the denial is free

    const dept = pick(h.store.usage({ groupBy: 'department' }), 'Finance');
    expect(dept.calls - pick(before.department, 'Finance').calls).toBe(3);

    const tool = pick(h.store.usage({ groupBy: 'tool' }), 'finance__list_invoices');
    expect(tool.calls - pick(before.tool, 'finance__list_invoices').calls).toBe(2);

    expect(h.store.usage({ groupBy: 'user', since: '2999-01-01' })).toEqual([]);
  });
});

describe('report endpoints', () => {
  it('serves the usage report to a role with reports', async () => {
    await (await h.client('alice')).callTool({ name: 'ops__echo', arguments: { message: 'x' } });
    const response = await h.get('/reports/usage?group_by=department', await h.token('carol'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as any;
    expect(body.groupBy).toBe('department');
    expect(body.rows.find((r: { key: string }) => r.key === 'Engineering').calls).toBeGreaterThan(0);
    expect(body.totals.calls).toBeGreaterThan(0);
  });

  it('serves recent request rows to a role with reports', async () => {
    const body = (await (await h.get("/reports/requests?limit=3", await h.token("carol"))).json()) as any;
    expect(body.requests.length).toBeGreaterThan(0);
    expect(body.requests.length).toBeLessThanOrEqual(3);
    expect(body.requests[0]).toHaveProperty('outcome');
  });

  it('refuses everyone else and requires a token', async () => {
    expect((await h.get('/reports/usage', await h.token('alice'))).status).toBe(403);
    expect((await h.get('/reports/requests', await h.token('bob'))).status).toBe(403);
    expect((await h.get('/reports/usage')).status).toBe(401);
  });

  it('is read-only and validates its parameters', async () => {
    const token = await h.token('carol');
    const post = await fetch(`${h.url}/reports/usage`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    expect(post.status).toBe(405);
    expect((await h.get('/reports/usage?group_by=password', token)).status).toBe(400);
    expect((await h.get("/reports/usage?since=1'%20OR%201=1", token)).status).toBe(400);
  });
});

describe('traces', () => {
  it('emits one span per tool call with caller, tool and outcome', async () => {
    await (await h.client('alice')).callTool({ name: 'ops__summarize', arguments: { text: 'a b c' } });
    const [span] = spans.getFinishedSpans().filter((s) => s.name === 'tools/call ops__summarize');
    expect(span).toBeDefined();
    expect(span!.attributes).toMatchObject({
      'mcp.method.name': 'tools/call',
      'gen_ai.tool.name': 'ops__summarize',
      'enduser.id': 'alice',
      'gateway.department': 'Engineering',
      'gateway.upstream': 'ops',
      'gateway.outcome': 'allowed',
    });
    expect(span!.attributes['gateway.cost_usd']).toBeGreaterThan(0);
    // The log row carries the trace id, so a log line leads to its trace.
    expect(lastCall().traceId).toBe(span!.spanContext().traceId);
  });

  it('marks a denied call as an error span', async () => {
    await expect((await h.client('bob')).callTool({ name: 'ops__echo', arguments: { message: 'x' } })).rejects.toThrow();
    const [span] = spans.getFinishedSpans().filter((s) => s.name === 'tools/call ops__echo');
    expect(span!.attributes['gateway.outcome']).toBe('denied');
    expect(span!.status.code).toBe(2); // SpanStatusCode.ERROR
  });

  it('continues a trace started by the caller', async () => {
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    const response = await fetch(`${h.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await h.token('alice')}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        traceparent: `00-${traceId}-b7ad6b7169203331-01`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ops__echo', arguments: { message: 'hi' } } }),
    });
    expect(response.status).toBe(200);
    await response.text();
    const span = spans.getFinishedSpans().find((s) => s.name === 'tools/call ops__echo')!;
    expect(span.spanContext().traceId).toBe(traceId);
  });
});
