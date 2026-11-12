import { generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOidcVerifier, identityOf } from '../src/auth.ts';
import { createDevIssuer } from '../src/dev/issuer.ts';
import { serve } from '../src/http.ts';
import { AUDIENCE, ISSUER, startHarness, USERS, type Harness } from './harness.ts';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(() => h.stop());

const rpc = (token?: string, extra: Record<string, string> = {}) =>
  fetch(`${h.url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

describe('authentication at the gateway', () => {
  it('rejects a request with no token and points the client at the metadata document', async () => {
    const response = await rpc();
    expect(response.status).toBe(401);
    const challenge = response.headers.get('www-authenticate')!;
    expect(challenge).toContain('Bearer');
    expect(challenge).toContain(`resource_metadata="${h.url}/.well-known/oauth-protected-resource/mcp"`);
    expect(h.store.recent(1)[0]).toMatchObject({ outcome: 'unauthenticated', user: null, reason: 'no token' });
  });

  it('publishes protected-resource metadata naming the issuer', async () => {
    const response = await h.get('/.well-known/oauth-protected-resource/mcp');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ resource: `${h.url}/mcp`, authorization_servers: [ISSUER] });
  });

  it('accepts a valid token', async () => {
    expect((await rpc(await h.token('alice'))).status).toBe(200);
  });

  it.each([
    ['garbage', async () => 'not-a-jwt'],
    ['expired', () => h.issuer.mint('alice', { expiresIn: Math.floor(Date.now() / 1000) - 3600 })],
    ['for another audience', () => h.issuer.mint('alice', { audience: 'some-other-api' })],
    ['from another issuer', () => h.issuer.mint('alice', { issuer: 'https://evil.test' })],
  ])('rejects a token that is %s', async (_label, make) => {
    const response = await rpc(await make());
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
  });

  it('rejects a token signed by a key the issuer does not publish', async () => {
    const { privateKey } = await generateKeyPair('RS256');
    const forged = await new SignJWT({ groups: ['platform-admins'] })
      .setProtectedHeader({ alg: 'RS256' })
      .setSubject('mallory')
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime('1h')
      .sign(privateKey);
    expect((await rpc(forged)).status).toBe(401);
  });

  it('rejects unsigned and symmetric-key tokens', async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const claims = { sub: 'mallory', iss: ISSUER, aud: AUDIENCE, exp: Math.floor(Date.now() / 1000) + 3600, groups: ['platform-admins'] };
    expect((await rpc(`${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`)).status).toBe(401);

    // HS256 "signed" with the public key material: the classic algorithm-confusion attack.
    const hs = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(JSON.stringify(h.issuer.jwks.keys[0])));
    expect((await rpc(hs)).status).toBe(401);
  });

  it('refuses browser requests from origins that are not allowed', async () => {
    const token = await h.token('alice');
    expect((await rpc(token, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await rpc(token, { origin: 'https://app.example.com' })).status).toBe(200);
  });

  it('answers 404 for unknown paths and 200 for the health check without a token', async () => {
    expect((await h.get('/admin')).status).toBe(404);
    expect((await h.get('/healthz')).status).toBe(200);
  });
});

describe('OIDC verifier', () => {
  it('finds the JWKS through discovery and maps claims to an identity', async () => {
    const holder: { fetch?: (r: Request) => Promise<Response> | Response } = {};
    const http = await serve((r) => holder.fetch!(r));
    try {
      const issuer = await createDevIssuer({ issuerUrl: http.url, audience: AUDIENCE, users: USERS });
      holder.fetch = issuer.fetch;
      const verifier = createOidcVerifier({ issuer: http.url, audience: AUDIENCE });
      const info = await verifier.verifyAccessToken(await issuer.mint('bob'));
      expect(identityOf(info)).toEqual({
        user: 'bob',
        email: 'bob@example.com',
        department: 'Finance',
        groups: ['finance'],
        clientId: 'dev-client',
      });
      expect(info.scopes).toEqual(['openid', 'mcp']);
      expect(info.expiresAt).toBeGreaterThan(Date.now() / 1000);
    } finally {
      await http.close();
    }
  });

  it('refuses a discovery document that names a different issuer', async () => {
    const http = await serve(() => Response.json({ issuer: 'https://someone-else.test', jwks_uri: 'https://someone-else.test/jwks' }));
    try {
      const verifier = createOidcVerifier({ issuer: http.url, audience: AUDIENCE });
      await expect(verifier.verifyAccessToken('x.y.z')).rejects.toThrow(/cannot load signing keys/);
    } finally {
      await http.close();
    }
  });

  it('reads Okta-style claims: scp array, cid client id, custom groups claim, department from first group', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const token = await new SignJWT({ scp: ['mcp.read'], cid: '0oa123', 'https://example.com/groups': ['finance', 'everyone'] })
      .setProtectedHeader({ alg: 'RS256' })
      .setSubject('00u1')
      .setIssuer(ISSUER)
      .setAudience('api://default')
      .setExpirationTime('5m')
      .sign(privateKey);
    const verifier = createOidcVerifier({ issuer: ISSUER, audience: 'api://default', groupsClaim: 'https://example.com/groups', keys: async () => publicKey });
    const info = await verifier.verifyAccessToken(token);
    expect(info.scopes).toEqual(['mcp.read']);
    expect(identityOf(info)).toMatchObject({ user: '00u1', clientId: '0oa123', groups: ['finance', 'everyone'], department: 'finance' });
  });
});

describe('dev issuer login (authorization code with PKCE)', () => {
  it('issues a token the gateway accepts, and each code works once', async () => {
    const { createHash, randomBytes } = await import('node:crypto');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const redirectUri = 'http://localhost:9999/callback';
    const authorize = new URL(`${ISSUER}/authorize`);
    authorize.search = new URLSearchParams({
      response_type: 'code',
      client_id: 'test',
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
    }).toString();

    const picker = await h.issuer.fetch(new Request(authorize));
    expect(await picker.text()).toContain('Development login');

    authorize.searchParams.set('login', 'carol');
    const redirect = await h.issuer.fetch(new Request(authorize));
    expect(redirect.status).toBe(302);
    const location = new URL(redirect.headers.get('location')!);
    expect(location.searchParams.get('state')).toBe('xyz');
    const code = location.searchParams.get('code')!;

    const exchange = (codeVerifier: string) =>
      h.issuer.fetch(
        new Request(`${ISSUER}/token`, {
          method: 'POST',
          body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri }),
        }),
      );
    const tokens = await exchange(verifier);
    expect(tokens.status).toBe(200);
    const { access_token } = (await tokens.json()) as { access_token: string };
    expect((await h.get('/reports/usage', access_token)).status).toBe(200);
    expect((await exchange(verifier)).status).toBe(400); // replay
  });

  it('rejects a wrong PKCE verifier and non-loopback redirects', async () => {
    const authorize = new URL(`${ISSUER}/authorize?response_type=code&client_id=t&code_challenge=abc&code_challenge_method=S256&login=alice`);
    authorize.searchParams.set('redirect_uri', 'https://evil.example/cb');
    expect((await h.issuer.fetch(new Request(authorize))).status).toBe(400);

    authorize.searchParams.set('redirect_uri', 'http://127.0.0.1:1/cb');
    const redirect = await h.issuer.fetch(new Request(authorize));
    const code = new URL(redirect.headers.get('location')!).searchParams.get('code')!;
    const bad = await h.issuer.fetch(
      new Request(`${ISSUER}/token`, {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: 'wrong', redirect_uri: 'http://127.0.0.1:1/cb' }),
      }),
    );
    expect(bad.status).toBe(400);
  });
});
