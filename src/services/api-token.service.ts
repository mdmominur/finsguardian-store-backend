/**
 * Scoped API tokens for the external agent API (`/api/v1/ext/*`).
 *
 * Design:
 *   • The plaintext token is generated once and returned once. Only its SHA-256 hash is stored,
 *     so a database leak does not hand out working credentials.
 *   • Scopes are plain strings (`products:read`, …). Adding a scope needs no schema change — the
 *     allow-list below is the single source of truth, and route handlers ask for one scope each.
 *   • Revocation is a timestamp (`revoked_at`), never a row delete, so the Settings list keeps the
 *     audit trail of what was issued and when it was switched off.
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { apiTokens, shopUsers } from '../db/schema/index.js';
import { AppError } from '../lib/errors.js';

/** Every scope the external API understands. Keep in sync with `docs/EXTERNAL_API.md`. */
export const API_TOKEN_SCOPES = [
  /** Read products, categories, brands. */
  'products:read',
  /** Create and edit products. */
  'products:write',
  /** Read the category tree and brands. */
  'categories:read',
  /** Create/rename/deactivate categories and brands. */
  'categories:write',
  /** Read a product's storefront profile (SEO, descriptions, visibility). */
  'website:read',
  /** Edit a product's storefront profile. */
  'website:write',
  /** Upload storefront images (product cover/gallery). */
  'assets:write',
] as const;

export type ApiTokenScope = (typeof API_TOKEN_SCOPES)[number];

export const API_TOKEN_SCOPE_SET = new Set<string>(API_TOKEN_SCOPES);

export function isApiTokenScope(v: string): v is ApiTokenScope {
  return API_TOKEN_SCOPE_SET.has(v);
}

/** Drops unknown/duplicate scope names — used on both create and update paths. */
export function sanitizeApiTokenScopes(raw: unknown): ApiTokenScope[] {
  if (!Array.isArray(raw)) return [];
  const out: ApiTokenScope[] = [];
  for (const x of raw) {
    if (typeof x === 'string' && isApiTokenScope(x) && !out.includes(x)) out.push(x);
  }
  return out;
}

/** `fsg_live_` + 32 url-safe characters. The prefix makes leaked keys easy to spot in logs. */
const TOKEN_PREFIX = 'fsg_live_';
const TOKEN_SECRET_BYTES = 24;

export type ApiTokenRow = typeof apiTokens.$inferSelect;

export type PublicApiToken = {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  status: 'active' | 'revoked' | 'expired';
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
};

export function hashApiToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

function mintToken(): { token: string; hash: string; prefix: string } {
  const secret = randomBytes(TOKEN_SECRET_BYTES).toString('base64url');
  const token = `${TOKEN_PREFIX}${secret}`;
  return {
    token,
    hash: hashApiToken(token),
    // Enough to recognise the row in Settings, not enough to reconstruct the secret.
    prefix: `${TOKEN_PREFIX}${secret.slice(0, 4)}`,
  };
}

function tokenStatus(row: ApiTokenRow): PublicApiToken['status'] {
  if (row.revokedAt) return 'revoked';
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return 'expired';
  return 'active';
}

export function toPublicApiToken(row: ApiTokenRow): PublicApiToken {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    scopes: row.scopes ?? [],
    status: tokenStatus(row),
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
  };
}

export async function listApiTokens(shopId: string): Promise<PublicApiToken[]> {
  const rows = await db
    .select()
    .from(apiTokens)
    .where(eq(apiTokens.shopId, shopId))
    .orderBy(desc(apiTokens.createdAt));
  return rows.map(toPublicApiToken);
}

export async function createApiToken(
  shopId: string,
  input: {
    name: string;
    scopes: string[];
    expiresInDays?: number | null;
    createdByUserId?: string | null;
  },
): Promise<{ token: string; item: PublicApiToken }> {
  const scopes = sanitizeApiTokenScopes(input.scopes);
  if (scopes.length === 0) {
    throw AppError.badRequest('Pick at least one scope for this token.');
  }

  const expiresInDays = input.expiresInDays ?? null;
  // `expiresInDays` is a whole number of days; ignore anything the caller cannot express as one
  // instead of persisting `Invalid Date` (which Postgres would reject as a 500).
  const days = expiresInDays === null ? null : Math.floor(Number(expiresInDays));
  const expiresAt =
    days === null || !Number.isFinite(days)
      ? null
      : new Date(Date.now() + Math.max(1, days) * 24 * 60 * 60 * 1000);

  const minted = mintToken();
  const [row] = await db
    .insert(apiTokens)
    .values({
      shopId,
      name: input.name.trim(),
      tokenPrefix: minted.prefix,
      tokenHash: minted.hash,
      scopes,
      createdBy: input.createdByUserId ?? null,
      expiresAt,
      createdAt: new Date(),
    })
    .returning();

  if (!row) throw AppError.conflict('Could not create API token');
  // The only time the plaintext token leaves the server.
  return { token: minted.token, item: toPublicApiToken(row) };
}

export async function revokeApiToken(shopId: string, id: string): Promise<PublicApiToken> {
  const [row] = await db
    .update(apiTokens)
    // Shop filter is part of the UPDATE, not a post-check: otherwise a guessed id from another
    // shop would be revoked first and reported as 404 afterwards.
    // `coalesce` keeps the *first* revocation instant, so a retried DELETE is idempotent and the
    // Settings audit trail does not drift on every retry.
    .set({ revokedAt: sql`coalesce(${apiTokens.revokedAt}, now())` })
    .where(and(eq(apiTokens.id, id), eq(apiTokens.shopId, shopId)))
    .returning();

  if (!row) throw AppError.notFound('API token not found');
  return toPublicApiToken(row);
}

/**
 * Resolves a bearer token to its shop + scopes. Throws 401 for anything that is not a live token,
 * so an agent gets a clear "revoked"/"expired" message instead of an empty catalog.
 */
export async function resolveApiToken(raw: string): Promise<ApiTokenRow> {
  const token = raw.trim();
  if (!token) throw AppError.unauthorized('Missing API token');

  const [row] = await db
    .select()
    .from(apiTokens)
    .where(eq(apiTokens.tokenHash, hashApiToken(token)))
    .limit(1);

  if (!row) throw AppError.unauthorized('Invalid API token');
  if (row.revokedAt) throw AppError.unauthorized('This API token was revoked');
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
    throw AppError.unauthorized('This API token has expired');
  }
  return row;
}

/** Best-effort `last_used_at` stamp, throttled so a busy agent does not write on every request. */
export async function touchApiTokenLastUsed(row: ApiTokenRow): Promise<void> {
  const now = Date.now();
  if (row.lastUsedAt && now - row.lastUsedAt.getTime() < 60_000) return;
  await db.update(apiTokens).set({ lastUsedAt: new Date(now) }).where(eq(apiTokens.id, row.id));
}

/**
 * The **user** an API-token request acts as, for audit columns (`created_by` / `updated_by`).
 *
 * `api_tokens.created_by` is `ON DELETE SET NULL`, so a token outlives the staff user who minted it.
 * Falling back to the shop owner keeps every audit FK pointing at a real `users` row — the token's
 * own id must never be used as a user id, because it would violate that foreign key.
 */
export async function resolveApiTokenActorUserId(row: ApiTokenRow): Promise<string | null> {
  if (row.createdBy) return row.createdBy;
  const [owner] = await db
    .select({ userId: shopUsers.userId })
    .from(shopUsers)
    .where(and(eq(shopUsers.shopId, row.shopId), eq(shopUsers.role, 'owner')))
    .limit(1);
  return owner?.userId ?? null;
}
