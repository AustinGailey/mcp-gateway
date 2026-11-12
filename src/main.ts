import { join } from 'node:path';
import { AuditStore } from './audit.ts';
import { createOidcVerifier } from './auth.ts';
import { loadConfig } from './config.ts';
import { createGateway } from './gateway.ts';
import { serve } from './http.ts';
import { startTelemetry } from './telemetry.ts';
import { UpstreamPool } from './upstreams.ts';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is required`);
    process.exit(1);
  }
  return value;
}

const env = process.env;
const port = Number(env.PORT ?? 8080);
const issuer = required('OIDC_ISSUER');
const audience = required('OIDC_AUDIENCE');
const publicUrl = env.PUBLIC_URL ?? `http://localhost:${port}`;
const dataDir = env.DATA_DIR ?? './data';
const log = (message: string): void => console.log(`${new Date().toISOString()} ${message}`);

const config = loadConfig(env.GATEWAY_CONFIG ?? './config/gateway.yaml');
const telemetry = startTelemetry();
const store = new AuditStore({ dbPath: join(dataDir, 'gateway.db'), jsonlPath: join(dataDir, 'requests.jsonl') });
const upstreams = new UpstreamPool(config, log);

const gateway = createGateway({
  config,
  store,
  upstreams,
  publicUrl,
  issuer,
  tracer: telemetry.tracer,
  log,
  allowedOrigins: (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  verifier: createOidcVerifier({
    issuer,
    audience,
    jwksUri: env.OIDC_JWKS_URI,
    groupsClaim: env.OIDC_GROUPS_CLAIM,
    departmentClaim: env.OIDC_DEPARTMENT_CLAIM,
  }),
});

const listening = await serve(gateway.fetch, { port, host: env.HOST ?? '0.0.0.0' });
log(`mcp-gateway listening on :${listening.port} (public ${publicUrl}, issuer ${issuer}, upstreams ${Object.keys(config.upstreams).join(', ')})`);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    log(`${signal} received, shutting down`);
    await listening.close();
    await gateway.close();
    await upstreams.close();
    await telemetry.shutdown();
    store.close();
    process.exit(0);
  });
}
