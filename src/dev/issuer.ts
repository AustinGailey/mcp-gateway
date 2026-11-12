/**
 * Local development OIDC issuer. NOT FOR PRODUCTION.
 *
 * It exists so the gateway can be run and tested with no identity-provider
 * account. It signs real RS256 tokens and serves real discovery and JWKS
 * documents, so the gateway validates them exactly as it would validate
 * tokens from Okta or any other provider. What it does not do is check a
 * password: anyone who can reach it can log in as any listed user.
 *
 * Endpoints: discovery, /jwks, /register (dynamic client registration),
 * /authorize + /token (authorization code with PKCE, with a user picker in
 * place of a login form), and a `password` grant shortcut for scripts.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { parse } from 'yaml';
import { json, serve, type FetchHandler } from '../http.ts';

export interface DevUser {
  email: string;
  groups: string[];
  department: string;
}

export interface DevIssuer {
  fetch: FetchHandler;
  issuerUrl: string;
  jwks: { keys: JWK[] };
  /** Mint an access token directly. `overrides` lets tests forge bad tokens. */
  mint(username: string, overrides?: { audience?: string; issuer?: string; expiresIn?: string | number; clientId?: string }): Promise<string>;
}

export async function createDevIssuer(options: {
  issuerUrl: string;
  audience: string;
  users: Record<string, DevUser>;
}): Promise<DevIssuer> {
  const issuerUrl = options.issuerUrl.replace(/\/$/, '');
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const kid = randomUUID();
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' }] };
  const codes = new Map<string, { username: string; challenge: string; redirectUri: string; clientId: string; expires: number }>();

  const mint: DevIssuer['mint'] = async (username, overrides = {}) => {
    const user = options.users[username];
    if (!user) throw new Error(`unknown dev user "${username}"`);
    return new SignJWT({
      email: user.email,
      groups: user.groups,
      department: user.department,
      scope: 'openid mcp',
      azp: overrides.clientId ?? 'dev-client',
    })
      .setProtectedHeader({ alg: 'RS256', kid, typ: 'at+jwt' })
      .setSubject(username)
      .setIssuer(overrides.issuer ?? issuerUrl)
      .setAudience(overrides.audience ?? options.audience)
      .setIssuedAt()
      .setExpirationTime(overrides.expiresIn ?? '1h')
      .setJti(randomUUID())
      .sign(privateKey);
  };

  const metadata = {
    issuer: issuerUrl,
    authorization_endpoint: `${issuerUrl}/authorize`,
    token_endpoint: `${issuerUrl}/token`,
    registration_endpoint: `${issuerUrl}/register`,
    jwks_uri: `${issuerUrl}/jwks`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'password'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    scopes_supported: ['openid', 'mcp'],
  };

  const tokenResponse = async (username: string, clientId?: string): Promise<Response> =>
    json({ access_token: await mint(username, { clientId }), token_type: 'Bearer', expires_in: 3600, scope: 'openid mcp' }, 200, {
      'cache-control': 'no-store',
    });
  const oauthError = (error: string, description: string, status = 400): Response => json({ error, error_description: description }, status);

  const fetch: FetchHandler = async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/healthz') return json({ status: 'ok' });
    if (path === '/.well-known/openid-configuration' || path === '/.well-known/oauth-authorization-server') return json(metadata);
    if (path === '/jwks') return json(jwks);

    if (path === '/register' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      return json({ ...body, client_id: `dev-${randomUUID()}`, token_endpoint_auth_method: 'none' }, 201);
    }

    if (path === '/authorize' && request.method === 'GET') {
      const q = url.searchParams;
      const redirectUri = q.get('redirect_uri') ?? '';
      // Loopback redirects only: this issuer must never hand a code to a remote site.
      let redirect: URL;
      try {
        redirect = new URL(redirectUri);
      } catch {
        return oauthError('invalid_request', 'redirect_uri is required');
      }
      if (!['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname)) {
        return oauthError('invalid_request', 'the dev issuer only redirects to loopback addresses');
      }
      if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) {
        return oauthError('invalid_request', 'response_type=code with an S256 code_challenge is required');
      }

      const login = q.get('login');
      if (!login) {
        const links = Object.entries(options.users)
          .map(([name, user]) => {
            const next = new URL(url.pathname + url.search, issuerUrl);
            next.searchParams.set('login', name);
            return `<li><a href="${escapeHtml(next.pathname + next.search)}">${escapeHtml(name)}</a> — ${escapeHtml(user.department)} (${escapeHtml(user.groups.join(', '))})</li>`;
          })
          .join('');
        return new Response(
          `<!doctype html><meta charset="utf-8"><title>Dev login</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto">
           <h1>Development login</h1><p>This is a local test issuer. Pick who to sign in as.</p><ul>${links}</ul></body>`,
          { headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (!options.users[login]) return oauthError('access_denied', 'unknown user');

      const code = randomUUID();
      codes.set(code, {
        username: login,
        challenge: q.get('code_challenge')!,
        redirectUri,
        clientId: q.get('client_id') ?? 'dev-client',
        expires: Date.now() + 60_000,
      });
      redirect.searchParams.set('code', code);
      redirect.searchParams.set('iss', issuerUrl);
      const state = q.get('state');
      if (state) redirect.searchParams.set('state', state);
      return new Response(null, { status: 302, headers: { location: redirect.href } });
    }

    if (path === '/token' && request.method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const grant = form.get('grant_type');

      if (grant === 'authorization_code') {
        const code = form.get('code') ?? '';
        const entry = codes.get(code);
        codes.delete(code); // single use, whether or not the exchange succeeds
        if (!entry || entry.expires < Date.now()) return oauthError('invalid_grant', 'unknown or expired code');
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (challenge !== entry.challenge) return oauthError('invalid_grant', 'PKCE verification failed');
        if (form.get('redirect_uri') !== entry.redirectUri) return oauthError('invalid_grant', 'redirect_uri mismatch');
        return tokenResponse(entry.username, entry.clientId);
      }

      if (grant === 'password') {
        // Script shortcut. No password is checked; see the header comment.
        const username = form.get('username') ?? '';
        if (!options.users[username]) return oauthError('invalid_grant', 'unknown user');
        return tokenResponse(username);
      }
      return oauthError('unsupported_grant_type', 'use authorization_code or password');
    }

    return json({ error: 'not found' }, 404);
  };

  return { fetch, issuerUrl, jwks, mint };
}

export function loadDevUsers(path: string): Record<string, DevUser> {
  return parse(readFileSync(path, 'utf8')) as Record<string, DevUser>;
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 4002);
  const issuer = await createDevIssuer({
    issuerUrl: process.env.ISSUER_URL ?? `http://localhost:${port}`,
    audience: process.env.OIDC_AUDIENCE ?? 'mcp-gateway',
    users: loadDevUsers(process.env.DEV_USERS ?? './config/dev-users.yaml'),
  });
  const listening = await serve(issuer.fetch, { port, host: process.env.HOST ?? '0.0.0.0' });
  console.log(`DEV ISSUER (not for production) listening on :${listening.port} as ${issuer.issuerUrl}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void listening.close().then(() => process.exit(0)));
}
