import { globMatch, type GatewayConfig, type Role, type Rule } from './config.ts';

/** Who is calling, as established from a verified token. */
export interface Identity {
  /** Stable subject identifier from the token (`sub`). */
  user: string;
  email?: string;
  department: string;
  groups: string[];
  /** OAuth client the token was issued to. */
  clientId: string;
}

export interface Decision {
  allowed: boolean;
  /** Names of the caller's roles; recorded with every request. */
  roles: string[];
  reason: string;
}

/**
 * Role-based access control. Default deny: a call is allowed only when one of
 * the caller's roles has a matching `allow` rule and none has a matching
 * `deny` rule. Deny always wins, whichever role it comes from.
 */
export class Policy {
  constructor(private readonly roles: Role[]) {}

  static fromConfig(config: GatewayConfig): Policy {
    return new Policy(config.roles);
  }

  rolesFor(identity: Pick<Identity, 'groups'>): Role[] {
    const groups = new Set(identity.groups);
    return this.roles.filter((role) => role.groups.some((g) => groups.has(g)));
  }

  roleNames(identity: Pick<Identity, 'groups'>): string[] {
    return this.rolesFor(identity).map((r) => r.name);
  }

  check(identity: Pick<Identity, 'groups'>, server: string, tool: string): Decision {
    const held = this.rolesFor(identity);
    const roles = held.map((r) => r.name);
    if (held.length === 0) return { allowed: false, roles, reason: 'no role matches the caller\'s groups' };

    for (const role of held) {
      if (role.deny.some((rule) => matches(rule, server, tool))) {
        return { allowed: false, roles, reason: `denied by role "${role.name}"` };
      }
    }
    for (const role of held) {
      if (role.allow.some((rule) => matches(rule, server, tool))) {
        return { allowed: true, roles, reason: `allowed by role "${role.name}"` };
      }
    }
    return { allowed: false, roles, reason: 'no allow rule matches' };
  }

  canReadReports(identity: Pick<Identity, 'groups'>): boolean {
    return this.rolesFor(identity).some((r) => r.reports);
  }
}

function matches(rule: Rule, server: string, tool: string): boolean {
  return globMatch(rule.server, server) && rule.tools.some((pattern) => globMatch(pattern, tool));
}
