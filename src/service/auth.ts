import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { identifier } from '../canonical.js';

export type Role = 'requester' | 'reviewer' | 'executor' | 'operator';

const VALID_ROLES: ReadonlySet<string> = new Set<Role>(['requester', 'reviewer', 'executor', 'operator']);

export interface Principal {
  readonly tenant: string;
  readonly actor: string;
  readonly roles: ReadonlySet<Role>;
  readonly authMethod: 'api_token' | 'jwt';
}

export interface ApiTokenConfig {
  readonly token: string;
  readonly tenant: string;
  readonly actor: string;
  readonly roles: readonly Role[];
}

export interface JwtAuthConfig {
  readonly secret: string;
  readonly issuer: string;
  readonly audience: string;
}

export interface AuthenticatorOptions {
  readonly apiTokens?: readonly ApiTokenConfig[];
  readonly jwt?: JwtAuthConfig;
  readonly sessionCookieName?: string;
}

interface StoredToken {
  readonly digest: Buffer;
  readonly principal: Principal;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key.length > 0) cookies.set(key, val);
  }
  return cookies;
}

function base64UrlDecode(segment: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    return Buffer.from(segment, 'base64url');
  } catch {
    return null;
  }
}

export function signHs256Token(
  payload: {
    readonly sub: string;
    readonly tenant: string;
    readonly roles: readonly Role[];
    readonly iss: string;
    readonly aud: string;
    readonly exp: number;
    readonly nbf?: number;
  },
  secret: string,
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${signature}`;
}

export class Authenticator {
  readonly #tokens: readonly StoredToken[];
  readonly #jwt: JwtAuthConfig | null;
  readonly #cookieName: string;

  constructor(options: AuthenticatorOptions) {
    this.#jwt = options.jwt ?? null;
    this.#cookieName = options.sessionCookieName ?? 'ak_session';
    this.#tokens = (options.apiTokens ?? []).map((entry) => {
      if (entry.token.length < 16) {
        throw new Error('Configured API tokens must be at least 16 characters');
      }
      const tenant = identifier(entry.tenant, 'tenant');
      const actor = identifier(entry.actor, 'actor');
      const roles = new Set<Role>();
      for (const role of entry.roles) {
        if (!VALID_ROLES.has(role)) throw new Error(`Invalid role: ${role}`);
        roles.add(role);
      }
      if (roles.size === 0) throw new Error('Token must grant at least one role');
      return {
        digest: sha256(entry.token),
        principal: Object.freeze({ tenant, actor, roles, authMethod: 'api_token' as const }),
      };
    });
  }

  authenticateRequest(req: IncomingMessage): Principal | null {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token.length === 0) return null;
      return this.verifyToken(token);
    }
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies.get(this.#cookieName);
    if (cookieToken) {
      return this.verifyToken(cookieToken);
    }
    return null;
  }

  verifyToken(token: string): Principal | null {
    const candidateDigest = sha256(token);
    let matched: Principal | null = null;
    for (const stored of this.#tokens) {
      if (timingSafeEqual(stored.digest, candidateDigest)) {
        matched = stored.principal;
      }
    }
    if (matched) return matched;

    if (this.#jwt) {
      return this.#verifyJwt(token, this.#jwt);
    }
    return null;
  }

  #verifyJwt(token: string, config: JwtAuthConfig): Principal | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, bodyB64, sigB64] = parts as [string, string, string];
    const headerBuf = base64UrlDecode(headerB64);
    const bodyBuf = base64UrlDecode(bodyB64);
    const sigBuf = base64UrlDecode(sigB64);
    if (!headerBuf || !bodyBuf || !sigBuf) return null;

    const expectedSig = createHmac('sha256', config.secret).update(`${headerB64}.${bodyB64}`).digest();
    if (sigBuf.length !== expectedSig.length || !timingSafeEqual(sigBuf, expectedSig)) {
      return null;
    }

    let header: unknown;
    let payload: unknown;
    try {
      header = JSON.parse(headerBuf.toString('utf8'));
      payload = JSON.parse(bodyBuf.toString('utf8'));
    } catch {
      return null;
    }
    if (typeof header !== 'object' || header === null || (header as Record<string, unknown>).alg !== 'HS256') {
      return null;
    }
    if (typeof payload !== 'object' || payload === null) return null;

    const claims = payload as Record<string, unknown>;
    const nowSec = Math.floor(Date.now() / 1000);
    if (claims.iss !== config.issuer || claims.aud !== config.audience) return null;
    if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= nowSec) return null;
    if (claims.nbf !== undefined && (typeof claims.nbf !== 'number' || claims.nbf > nowSec)) return null;
    if (typeof claims.sub !== 'string' || typeof claims.tenant !== 'string') return null;
    if (!Array.isArray(claims.roles) || claims.roles.length === 0) return null;

    const roles = new Set<Role>();
    for (const item of claims.roles) {
      if (typeof item !== 'string' || !VALID_ROLES.has(item)) return null;
      roles.add(item as Role);
    }

    try {
      const tenant = identifier(claims.tenant, 'tenant');
      const actor = identifier(claims.sub, 'actor');
      return Object.freeze({ tenant, actor, roles, authMethod: 'jwt' as const });
    } catch {
      return null;
    }
  }

  get sessionCookieName(): string {
    return this.#cookieName;
  }
}

export function hasAnyRole(principal: Principal, roles: readonly Role[]): boolean {
  return roles.some((role) => principal.roles.has(role));
}
