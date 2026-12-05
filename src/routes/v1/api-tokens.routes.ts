import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError, sendAppError } from '../../lib/errors.js';
import * as apiTokens from '../../services/api-token.service.js';

/**
 * Token management for the external agent API — Settings → API tokens.
 *
 * Owner-only by design: a token acts as the shop itself (it is not narrowed by staff permissions),
 * so handing a member the ability to mint one would let them escalate past their own permissions.
 */
function requireOwner(role: string): void {
  if (role !== 'owner') {
    throw AppError.forbidden('Only the shop owner can manage API tokens.');
  }
}

export async function registerApiTokenRoutes(app: FastifyInstance) {
  app.get('/api-tokens', { preHandler: [app.authenticate] }, async (request, reply) => {
    try {
      requireOwner(request.authUser.role);
      const items = await apiTokens.listApiTokens(request.authUser.shopId);
      return reply.send({ items });
    } catch (e) {
      if (e instanceof AppError) return sendAppError(reply, e);
      throw e;
    }
  });

  app.post('/api-tokens', { preHandler: [app.authenticate] }, async (request, reply) => {
    try {
      requireOwner(request.authUser.role);
      const body = z
        .object({
          name: z.string().trim().min(1).max(80),
          scopes: z.array(z.enum(apiTokens.API_TOKEN_SCOPES)).min(1),
          /** Optional lifetime; omit or null = never expires. */
          expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
        })
        .strict()
        .parse(request.body);

      const out = await apiTokens.createApiToken(request.authUser.shopId, {
        name: body.name,
        scopes: body.scopes,
        expiresInDays: body.expiresInDays ?? null,
        createdByUserId: request.authUser.userId,
      });
      return reply.status(201).send(out);
    } catch (e) {
      if (e instanceof z.ZodError) {
        return reply.status(400).send({ code: 'VALIDATION_ERROR', details: e.flatten() });
      }
      if (e instanceof AppError) return sendAppError(reply, e);
      throw e;
    }
  });

  app.delete('/api-tokens/:id', { preHandler: [app.authenticate] }, async (request, reply) => {
    try {
      requireOwner(request.authUser.role);
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const item = await apiTokens.revokeApiToken(request.authUser.shopId, id);
      return reply.send({ item });
    } catch (e) {
      if (e instanceof z.ZodError) {
        return reply.status(400).send({ code: 'VALIDATION_ERROR', details: e.flatten() });
      }
      if (e instanceof AppError) return sendAppError(reply, e);
      throw e;
    }
  });
}
