import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from '@modelcontextprotocol/server';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { Identity } from './policy.ts';

export interface OidcOptions {
  /** Issuer identifier, compared exactly with the token's `iss`. */
  issuer: string;
  /** Required audience (`aud`). For Okta this is the authorization server's audience. */
  audience: string;
  /** JWKS location. When unset it is read from the issuer's discovery document. */
  jwksUri?: string;
  /** Claim that carries the caller's groups. */
  groupsClaim?: string;
  /** Claim that carries the caller's department. Falls back to the first group. */
  departmentClaim?: string;
  /** Test seam: supply keys directly instead of fetching a JWKS. */
  keys?: JWTVerifyGetKey;
  /** Clock tolerance in seconds. */
  clockToleranceSeconds?: number;
}

const ALLOWED_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'ES256', 'ES384', 'EdDSA'];

/**
 * Validates access tokens issued by any OpenID Connect provider: signature
 * against the provider's JWKS, issuer, audience, expiry, and an asymmetric
 * algorithm allow-list (so `alg: none` and HMAC-with-public-key tokens fail).
 */
export function createOidcVerifier(options: OidcOptions): OAuthTokenVerifier {
  const groupsClaim = options.groupsClaim ?? 'groups';
  const departmentClaim = options.departmentClaim ?? 'department';
  let keys: Promise<JWTVerifyGetKey> | undefined = options.keys ? Promise.resolve(options.keys) : undefined;

  const getKeys = (): Promise<JWTVerifyGetKey> => {
    keys ??= resolveJwksUri(options).then((uri) => createRemoteJWKSet(new URL(uri)));
    // A failed discovery must not be cached, or one outage at startup would
    // lock every caller out until the process restarts.
    keys.catch(() => {
      keys = undefined;
    });
    return keys;
  };

  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let keySet: JWTVerifyGetKey;
      try {
        keySet = await getKeys();
      } catch (error) {
        throw new OAuthError(OAuthErrorCode.ServerError, `cannot load signing keys: ${(error as Error).message}`);
      }

      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, keySet, {
          issuer: options.issuer,
          audience: options.audience,
          algorithms: ALLOWED_ALGORITHMS,
          clockTolerance: options.clockToleranceSeconds ?? 5,
          requiredClaims: ['sub', 'exp'],
        }));
      } catch (error) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, `token rejected: ${(error as Error).message}`);
      }

      const groups = toStringArray(payload[groupsClaim]);
      const department = typeof payload[departmentClaim] === 'string' && payload[departmentClaim]
        ? (payload[departmentClaim] as string)
        : (groups[0] ?? 'unassigned');
      const clientId = firstString(payload.azp, payload.client_id, payload.cid) ?? 'unknown';
      const identity: Identity = {
        user: payload.sub!,
        email: firstString(payload.email, payload.preferred_username),
        department,
        groups,
        clientId,
      };

      return {
        token,
        clientId,
        scopes: scopesOf(payload),
        expiresAt: payload.exp,
        extra: { identity },
      };
    },
  };
}

/** Recover the identity the verifier attached to a request's auth info. */
export function identityOf(authInfo: AuthInfo | undefined): Identity | undefined {
  return authInfo?.extra?.identity as Identity | undefined;
}

async function resolveJwksUri(options: OidcOptions): Promise<string> {
  if (options.jwksUri) return options.jwksUri;
  const base = options.issuer.replace(/\/$/, '');
  const candidates = [`${base}/.well-known/openid-configuration`, `${base}/.well-known/oauth-authorization-server`];
  let lastError = 'no discovery document found';
  for (const url of candidates) {
    try {
      const response = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        lastError = `${url} answered ${response.status}`;
        continue;
      }
      const doc = (await response.json()) as { issuer?: string; jwks_uri?: string };
      if (doc.issuer !== options.issuer) {
        // OIDC Discovery §4.3: the document's issuer must be the one we asked for.
        throw new Error(`discovery document issuer "${doc.issuer}" does not match "${options.issuer}"`);
      }
      if (!doc.jwks_uri) throw new Error(`${url} has no jwks_uri`);
      return doc.jwks_uri;
    } catch (error) {
      lastError = (error as Error).message;
    }
  }
  throw new Error(lastError);
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string' && value) return value.split(/[\s,]+/).filter(Boolean);
  return [];
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((v): v is string => typeof v === 'string' && v.length > 0);
}

function scopesOf(payload: JWTPayload): string[] {
  // RFC 9068 uses a space-separated `scope`; Okta uses an `scp` array.
  return [...new Set([...toStringArray(payload.scope), ...toStringArray(payload.scp)])];
}
