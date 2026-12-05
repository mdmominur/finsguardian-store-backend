import fp from 'fastify-plugin';
import { AppError, sendAppError } from '../lib/errors.js';
import {
  resolveApiToken,
  resolveApiTokenActorUserId,
  touchApiTokenLastUsed,
} from '../services/api-token.service.js';
import { assertMerchantShopWriteAllowed } from '../services/shop-subscription-access.service.js';

/** `Authorization: Bearer fsg_live_…` → the raw token, or `null` when the header is absent. */
function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/**
 * Authentication for the external agent API (`/api/v1/ext/*`).
 *
 * A token is shop-scoped, so the request is filled in as if the *shop* were signed in: `authUser`
 * carries the shop id (which the shop cache uses to invalidate on writes) and `role: 'owner'` with
 * no permission list, because scopes — not staff permissions — decide what the caller may do. Every
 * ext route re-checks its own scope, so a `products:read` token can never reach a write handler.
 */
export default fp(async (app) => {
  app.decorate('authenticateApiToken', async function authenticateApiToken(request, reply) {
    try {
      const raw = bearerToken(request.headers.authorization);
      if (!raw) {
        throw AppError.unauthorized(
          'Missing credentials. Send "Authorization: Bearer <api token>".',
        );
      }

      const row = await resolveApiToken(raw);
      // The token is the shop's credential, but audit columns want a *user*: the minting staff user,
      // or the current owner when that user was deleted. Never the token id — the users FK would fail.
      const actorUserId = await resolveApiTokenActorUserId(row);

      request.apiToken = {
        id: row.id,
        shopId: row.shopId,
        name: row.name,
        scopes: row.scopes ?? [],
        createdByUserId: actorUserId,
      };
      request.authUser = {
        // `userId` is only a last resort (a shop with no owner row at all): ext routes pass
        // `createdByUserId` explicitly wherever an audit column is written.
        userId: actorUserId ?? row.id,
        shopId: row.shopId,
        role: 'owner',
        permissions: [],
      };

      const method = request.method;
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        // Same subscription gate as the dashboard: a lapsed or suspended shop must not let an
        // agent keep writing catalog data.
        await assertMerchantShopWriteAllowed(row.shopId);
      }

      void touchApiTokenLastUsed(row).catch((err) => {
        request.log.warn({ err }, 'failed to stamp api token last_used_at');
      });
    } catch (err) {
      if (err instanceof AppError) {
        // RFC 6750: a 401 that another credential could fix should name the scheme it expects.
        if (err.statusCode === 401) reply.header('WWW-Authenticate', 'Bearer realm="ext"');
        return sendAppError(reply, err);
      }
      throw err;
    }
  });
});
