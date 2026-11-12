/**
 * Sample upstream MCP server, used by the quick start, the demo and the tests.
 *
 * It stands in for the real servers a gateway would front. Two profiles exist
 * so the demo can show access split by department:
 *   ops      echo, get_weather, summarize, delete_record
 *   finance  list_invoices, get_invoice, refund_invoice
 */
import { pathToFileURL } from 'node:url';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { USAGE_META_KEY } from '../audit.ts';
import { json, serve, type FetchHandler } from '../http.ts';

export type Profile = 'ops' | 'finance';

export interface SampleUpstream {
  fetch: FetchHandler;
  /** Names of the tools that were actually executed, in order. */
  calls: string[];
}

const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });

export function createSampleUpstream(profile: Profile, options: { token?: string } = {}): SampleUpstream {
  const calls: string[] = [];

  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: `sample-${profile}`, version: '0.1.0' });

    if (profile === 'ops') {
      server.registerTool(
        'echo',
        { description: 'Return the message unchanged', inputSchema: z.object({ message: z.string() }) },
        async ({ message }) => {
          calls.push('echo');
          return text(message);
        },
      );
      server.registerTool(
        'get_weather',
        { description: 'Current weather for a city (canned data)', inputSchema: z.object({ city: z.string() }) },
        async ({ city }) => {
          calls.push('get_weather');
          return text(`${city}: 18°C, clear`);
        },
      );
      server.registerTool(
        'summarize',
        {
          description: 'Summarize text. Stands in for a tool that calls a paid model and reports its token usage.',
          inputSchema: z.object({ text: z.string() }),
        },
        async ({ text: input }) => {
          calls.push('summarize');
          const words = input.split(/\s+/).filter(Boolean);
          const summary = words.slice(0, 12).join(' ') + (words.length > 12 ? '…' : '');
          return {
            ...text(summary),
            // A real tool would report what its model call consumed.
            _meta: { [USAGE_META_KEY]: { inputTokens: Math.ceil(input.length / 4), outputTokens: Math.ceil(summary.length / 4) } },
          };
        },
      );
      server.registerTool(
        'delete_record',
        {
          description: 'Delete a record by id (destructive)',
          inputSchema: z.object({ id: z.string() }),
          annotations: { destructiveHint: true },
        },
        async ({ id }) => {
          calls.push('delete_record');
          return text(`record ${id} deleted`);
        },
      );
    } else {
      const invoices = [
        { id: 'INV-1001', customer: 'Acme Co', amountUsd: 1200 },
        { id: 'INV-1002', customer: 'Globex', amountUsd: 480 },
      ];
      server.registerTool('list_invoices', { description: 'List open invoices' }, async () => {
        calls.push('list_invoices');
        return text(JSON.stringify(invoices));
      });
      server.registerTool(
        'get_invoice',
        { description: 'Fetch one invoice', inputSchema: z.object({ id: z.string() }) },
        async ({ id }) => {
          calls.push('get_invoice');
          const invoice = invoices.find((i) => i.id === id);
          return invoice ? text(JSON.stringify(invoice)) : { ...text(`no invoice ${id}`), isError: true };
        },
      );
      server.registerTool(
        'refund_invoice',
        {
          description: 'Refund an invoice (moves money)',
          inputSchema: z.object({ id: z.string() }),
          annotations: { destructiveHint: true },
        },
        async ({ id }) => {
          calls.push('refund_invoice');
          return text(`invoice ${id} refunded`);
        },
      );
    }
    return server;
  });

  const fetch: FetchHandler = async (request) => {
    const path = new URL(request.url).pathname;
    if (path === '/healthz') return json({ status: 'ok' });
    if (path !== '/mcp') return json({ error: 'not found' }, 404);
    // Only the gateway holds this credential, so callers cannot go around it.
    if (options.token && request.headers.get('authorization') !== `Bearer ${options.token}`) {
      return json({ error: 'unauthorized' }, 401);
    }
    return handler.fetch(request);
  };

  return { fetch, calls };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const profile = (process.env.UPSTREAM_PROFILE ?? 'ops') as Profile;
  const upstream = createSampleUpstream(profile, { token: process.env.UPSTREAM_TOKEN });
  const listening = await serve(upstream.fetch, { port: Number(process.env.PORT ?? 4001), host: process.env.HOST ?? '0.0.0.0' });
  console.log(`sample upstream (${profile}) listening on :${listening.port}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void listening.close().then(() => process.exit(0)));
}
