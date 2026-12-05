import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Role } from '../lib/rbac.js';

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: {
      sub: string;
      sid: string;
      role: Role;
      /** Granted permission keys for members; omitted or ignored for owners. */
      perms?: string[];
    };
    user: {
      sub: string;
      sid: string;
      role: Role;
      perms?: string[];
    };
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
    /** External agent API (`/api/v1/ext/*`): resolves `Authorization: Bearer fsg_live_…`. */
    authenticateApiToken: (
      request: FastifyRequest,
      reply: FastifyReply,
    ) => Promise<void>;
  }

  interface FastifyRequest {
    authUser: {
      userId: string;
      shopId: string;
      role: Role;
      /** Effective keys for this session (empty for owners — hasPermission bypasses). */
      permissions: string[];
    };
    /** Present only on `/api/v1/ext/*` requests authenticated with an API token. */
    apiToken?: {
      id: string;
      shopId: string;
      name: string;
      /** Granted scope names, e.g. `['products:read']`. */
      scopes: string[];
      createdByUserId: string | null;
    };
  }
}
