import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { CallToolResult, Tool } from '@modelcontextprotocol/client';
import { TOOL_SEPARATOR, type GatewayConfig, type UpstreamConfig } from './config.ts';

export interface UpstreamTool {
  server: string;
  /** The tool as the upstream describes it; `name` is the upstream's own name. */
  tool: Tool;
}

/** What the gateway needs from its upstreams. Implemented by {@link UpstreamPool}; faked in tests. */
export interface Upstreams {
  listTools(): Promise<UpstreamTool[]>;
  callTool(server: string, name: string, args: Record<string, unknown> | undefined, meta?: Record<string, unknown>): Promise<CallToolResult>;
  has(server: string): boolean;
  close(): Promise<void>;
}

/** Split `<upstream>__<tool>` into its parts. */
export function splitToolName(gatewayName: string): { server: string; tool: string } | undefined {
  const at = gatewayName.indexOf(TOOL_SEPARATOR);
  if (at <= 0) return undefined;
  const tool = gatewayName.slice(at + TOOL_SEPARATOR.length);
  return tool ? { server: gatewayName.slice(0, at), tool } : undefined;
}

export const joinToolName = (server: string, tool: string): string => `${server}${TOOL_SEPARATOR}${tool}`;

interface Entry {
  config: UpstreamConfig;
  client?: Promise<Client>;
  tools?: { at: number; list: Tool[] };
}

/**
 * One long-lived MCP client per upstream, connected on first use with the
 * gateway's own credential. Tool lists are cached for a short time so that
 * `tools/list` does not fan out on every request.
 */
export class UpstreamPool implements Upstreams {
  private readonly entries = new Map<string, Entry>();
  private readonly ttlMs: number;

  constructor(
    config: Pick<GatewayConfig, 'upstreams' | 'toolCacheTtlSeconds'>,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.ttlMs = config.toolCacheTtlSeconds * 1000;
    for (const [name, upstream] of Object.entries(config.upstreams)) this.entries.set(name, { config: upstream });
  }

  has(server: string): boolean {
    return this.entries.has(server);
  }

  private connect(name: string, entry: Entry): Promise<Client> {
    entry.client ??= (async () => {
      // `auto` speaks the 2026-07-28 revision when the upstream supports it
      // and falls back to the 2025 handshake when it does not.
      const client = new Client({ name: 'mcp-gateway', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
      const transport = new StreamableHTTPClientTransport(new URL(entry.config.url), {
        requestInit: { headers: entry.config.headers },
      });
      await client.connect(transport, { timeout: entry.config.timeoutMs });
      return client;
    })();
    entry.client.catch(() => {
      entry.client = undefined;
    });
    return entry.client;
  }

  /** Drop a client after a transport failure so the next call reconnects. */
  private reset(entry: Entry): void {
    const previous = entry.client;
    entry.client = undefined;
    entry.tools = undefined;
    void previous?.then((c) => c.close()).catch(() => {});
  }

  async listTools(): Promise<UpstreamTool[]> {
    const lists = await Promise.all(
      [...this.entries].map(async ([name, entry]) => {
        if (entry.tools && Date.now() - entry.tools.at < this.ttlMs) return entry.tools.list.map((tool) => ({ server: name, tool }));
        try {
          const client = await this.connect(name, entry);
          const { tools } = await client.listTools(undefined, { timeout: entry.config.timeoutMs });
          entry.tools = { at: Date.now(), list: tools };
          return tools.map((tool) => ({ server: name, tool }));
        } catch (error) {
          // One unreachable upstream must not take the whole catalogue down.
          this.log(`upstream "${name}" tools/list failed: ${(error as Error).message}`);
          this.reset(entry);
          return [];
        }
      }),
    );
    return lists.flat();
  }

  async callTool(
    server: string,
    name: string,
    args: Record<string, unknown> | undefined,
    meta?: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const entry = this.entries.get(server);
    if (!entry) throw new Error(`unknown upstream "${server}"`);
    try {
      const client = await this.connect(server, entry);
      return await client.callTool(
        { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
        { timeout: entry.config.timeoutMs },
      );
    } catch (error) {
      if (!isProtocolError(error)) this.reset(entry);
      throw error;
    }
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.entries.values()].map(async (entry) => {
        try {
          await (await entry.client)?.close();
        } catch {
          /* already gone */
        }
      }),
    );
  }
}

/** A JSON-RPC error the upstream answered with, as opposed to a transport failure. */
export function isProtocolError(error: unknown): error is Error & { code: number } {
  return error instanceof Error && error.name === 'ProtocolError' && typeof (error as { code?: unknown }).code === 'number';
}
