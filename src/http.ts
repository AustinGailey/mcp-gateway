import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

export type FetchHandler = (request: Request) => Promise<Response> | Response;

export interface Listening {
  server: Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/**
 * Serve a web-standard `fetch` handler on `node:http`. Request bodies are
 * buffered up to `maxBodyBytes`; response bodies are streamed, so SSE works.
 */
export function serve(
  handler: FetchHandler,
  options: { port?: number; host?: string; maxBodyBytes?: number } = {},
): Promise<Listening> {
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const host = options.host ?? '127.0.0.1';

  const server = createServer(async (req, res) => {
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (Array.isArray(value)) for (const v of value) headers.append(key, v);
        else if (value !== undefined) headers.set(key, value);
      }
      const method = req.method ?? 'GET';
      let body: Buffer | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          size += (chunk as Buffer).length;
          if (size > maxBodyBytes) {
            res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end('{"error":"request body too large"}');
            return;
          }
          chunks.push(chunk as Buffer);
        }
        body = Buffer.concat(chunks);
      }
      // The path is all the handler routes on; the authority here is a
      // placeholder and is never trusted for anything.
      const url = new URL(req.url ?? '/', 'http://gateway.internal');
      const response = await handler(new Request(url, { method, headers, body, signal: abort.signal }));

      const out: Record<string, string | string[]> = {};
      response.headers.forEach((value, key) => {
        out[key] = value;
      });
      res.writeHead(response.status, out);
      if (response.body) Readable.fromWeb(response.body as never).on('error', () => res.destroy()).pipe(res);
      else res.end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"internal error"}');
      console.error('[http] unhandled error:', error);
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        server,
        port,
        url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
