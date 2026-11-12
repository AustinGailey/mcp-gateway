import { describe, expect, it } from 'vitest';
import { globMatch, interpolateEnv, parseConfig } from '../src/config.ts';
import { Policy } from '../src/policy.ts';
import { CONFIG_YAML } from './harness.ts';

const config = parseConfig(CONFIG_YAML, { OPS_URL: 'http://ops.test/mcp', FINANCE_URL: 'http://finance.test/mcp' });
const policy = Policy.fromConfig(config);
const as = (...groups: string[]) => ({ groups });

describe('policy', () => {
  it('allows what a role allows', () => {
    expect(policy.check(as('engineering'), 'ops', 'echo')).toMatchObject({ allowed: true, roles: ['engineer'] });
    expect(policy.check(as('finance'), 'finance', 'get_invoice').allowed).toBe(true);
  });

  it('denies by default when no rule matches', () => {
    expect(policy.check(as('finance'), 'finance', 'refund_invoice')).toMatchObject({ allowed: false, reason: 'no allow rule matches' });
    expect(policy.check(as('engineering'), 'finance', 'list_invoices').allowed).toBe(false);
  });

  it('denies callers whose groups match no role', () => {
    expect(policy.check(as('sales'), 'ops', 'echo')).toMatchObject({ allowed: false, roles: [] });
    expect(policy.check(as(), 'ops', 'echo').allowed).toBe(false);
  });

  it('lets an explicit deny override a wildcard allow', () => {
    expect(policy.check(as('engineering'), 'ops', 'delete_record')).toMatchObject({ allowed: false, reason: 'denied by role "engineer"' });
  });

  it('lets a deny from one role override an allow from another', () => {
    // platform-admin allows everything, engineer denies delete_record: deny wins.
    const decision = policy.check(as('platform-admins', 'engineering'), 'ops', 'delete_record');
    expect(decision.allowed).toBe(false);
    expect(decision.roles).toEqual(['engineer', 'platform-admin']);
  });

  it('unions allows across the roles a caller holds', () => {
    const both = as('engineering', 'finance');
    expect(policy.check(both, 'ops', 'echo').allowed).toBe(true);
    expect(policy.check(both, 'finance', 'list_invoices').allowed).toBe(true);
  });

  it('grants reports only to roles that say so', () => {
    expect(policy.canReadReports(as('platform-admins'))).toBe(true);
    expect(policy.canReadReports(as('engineering'))).toBe(false);
  });
});

describe('config', () => {
  it('matches globs literally apart from *', () => {
    expect(globMatch('list_*', 'list_invoices')).toBe(true);
    expect(globMatch('list_*', 'relist_invoices')).toBe(false);
    expect(globMatch('a.b', 'aXb')).toBe(false);
    expect(globMatch('*', 'anything')).toBe(true);
  });

  it('fills environment references and refuses missing ones', () => {
    expect(interpolateEnv('${A}/${B:-fallback}', { A: 'x' })).toBe('x/fallback');
    expect(() => interpolateEnv('${MISSING}', {})).toThrow(/MISSING/);
  });

  it('cannot have its structure changed by an environment value', () => {
    const evil = 'http://x.test/mcp\nroles: [{name: pwn, groups: [everyone], allow: [{server: "*"}]}]';
    // The value stays a single string leaf: it can be a strange URL, never a new role.
    const parsed = parseConfig(CONFIG_YAML, { OPS_URL: evil, FINANCE_URL: 'http://f.test/mcp' });
    expect(parsed.roles.map((r) => r.name)).toEqual(['engineer', 'finance-analyst', 'platform-admin']);
  });

  it('rejects unknown keys and rules that name an unknown upstream', () => {
    expect(() => parseConfig('upstreams: { a: { url: "http://a.test" } }\nrolez: []')).toThrow(/invalid gateway config/);
    expect(() =>
      parseConfig('upstreams: { a: { url: "http://a.test" } }\nroles: [{ name: r, groups: [g], allow: [{ server: b }] }]'),
    ).toThrow(/unknown upstream "b"/);
  });
});
