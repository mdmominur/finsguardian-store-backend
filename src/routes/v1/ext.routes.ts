import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../../db/client.js';
import { shops } from '../../db/schema/index.js';
import { isUniqueViolation, uniqueViolationMessage } from '../../lib/db-errors.js';
import { AppError, sendAppError } from '../../lib/errors.js';
import { type ApiTokenScope } from '../../services/api-token.service.js';
import * as catalog from '../../services/catalog.service.js';
import * as productService from '../../services/product.service.js';
import * as uomService from '../../services/uom.service.js';
import * as websiteProducts from '../../services/website-products.service.js';

/**
 * External agent API — `/api/v1/ext/*`.
 *
 * Authenticated with a shop-scoped API token (`Authorization: Bearer fsg_live_…`, see
 * `plugins/api-token-auth.ts`) instead of a staff session. Every route names the single scope it
 * needs, so a `products:read` token cannot reach a write handler even by accident.
 *
 * The JSON here is a **published contract** (`docs/EXTERNAL_API.md` + the OpenAPI file), so the
 * responses are projected explicitly instead of returning database rows verbatim: supplier cost
 * columns (`unit_cost`, `cost_method`) never leave this layer, and adding a column to `products`
 * cannot silently leak into an agent's payload.
 */

/** Rejects the request with a machine-readable scope error the agent can act on. */
function requireScope(request: FastifyRequest, scope: ApiTokenScope): void {
  const granted = request.apiToken?.scopes ?? [];
  if (granted.includes(scope)) return;
  throw new AppError(
    403,
    'INSUFFICIENT_SCOPE',
    `This API token is missing the "${scope}" scope.`,
    { required: scope, granted },
  );
}

/**
 * Wraps a handler with the error mapping every route in this file needs: zod → 400
 * `VALIDATION_ERROR`, Postgres unique violation → 409 `CONFLICT`, `AppError` → its own status/code.
 * Anything else bubbles to the app error handler unchanged.
 *
 * The 23505 mapping lives here (not only in `app.ts`) because plugin-scoped routes do not inherit
 * the root `setErrorHandler`, so without it a duplicate SKU/brand would leave as a bare 500.
 */
function handle(fn: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return await fn(request, reply);
    } catch (e) {
      if (e instanceof z.ZodError) {
        return reply.status(400).send({ code: 'VALIDATION_ERROR', details: e.flatten() });
      }
      if (isUniqueViolation(e)) {
        const constraint =
          typeof e === 'object' && e !== null && 'constraint' in e
            ? (e as { constraint?: string }).constraint
            : undefined;
        return reply.status(409).send({
          code: 'CONFLICT',
          message: uniqueViolationMessage(constraint),
          details: constraint ? { constraint } : undefined,
        });
      }
      if (e instanceof AppError) return sendAppError(reply, e);
      throw e;
    }
  };
}

const SELECT_LIMIT = z.coerce.number().int().min(1).max(100);

/** Raw shape of a service row, so projections stay tolerant of service internals. */
type Row = Record<string, unknown>;

function asText(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (v == null) return null;
  return String(v);
}

function asIso(v: unknown): string | null {
  return v instanceof Date ? v.toISOString() : null;
}

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * Product wire shape. Deliberately omits `unitCost` / `costMethod`: an API token integrates the
 * catalog and storefront, and must never be a back door to supplier pricing.
 */
function projectProduct(row: Row) {
  return {
    id: asText(row.id),
    sku: asText(row.sku),
    name: asText(row.name),
    barcode: asText(row.barcode),
    categoryId: asText(row.categoryId),
    brandId: asText(row.brandId),
    uomId: asText(row.uomId),
    trackingMode: asText(row.trackingMode),
    listPrice: asText(row.listPrice),
    minStockLevel: asText(row.minStockLevel),
    active: row.active !== false,
    isBundle: row.isBundle === true,
    inventoryTracked: row.inventoryTracked !== false,
    metadata: asObject(row.metadata),
    createdAt: asIso(row.createdAt),
    updatedAt: asIso(row.updatedAt),
  };
}

/** List rows also carry the on-hand snapshot the dashboard shows next to each product. */
function projectProductSummary(row: Row) {
  return {
    ...projectProduct(row),
    uomName: asText(row.uomName),
    uomSymbol: asText(row.uomSymbol),
    quantityOnHand: asText(row.quantityOnHand) ?? '0',
    stockBadge: asText(row.stockBadge) ?? 'GOOD',
  };
}

export async function registerExternalRoutes(app: FastifyInstance) {
  // ─── Identity ────────────────────────────────────────────────────────────

  /** Who am I? Lets an agent verify the token before doing anything else. Needs no scope. */
  app.get(
    '/me',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      const token = request.apiToken!;
      const [shop] = await db
        .select({ id: shops.id, name: shops.name, slug: shops.slug })
        .from(shops)
        .where(eq(shops.id, token.shopId))
        .limit(1);

      return reply.send({
        token: { id: token.id, name: token.name, scopes: token.scopes },
        shop: { id: shop?.id ?? token.shopId, name: shop?.name ?? null, slug: shop?.slug ?? null },
        api: { version: 'v1', basePath: '/api/v1/ext' },
      });
    }),
  );

  // ─── Products ────────────────────────────────────────────────────────────

  app.get(
    '/products',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'products:read');
      const q = z
        .object({
          /** Case-insensitive substring of product name, SKU, or barcode. */
          search: z.string().trim().min(1).optional(),
          categoryId: z.string().uuid().optional(),
          brandId: z.string().uuid().optional(),
          active: z
            .enum(['true', 'false'])
            .optional()
            .transform((v) => (v === undefined ? undefined : v === 'true')),
          limit: SELECT_LIMIT.default(50),
          offset: z.coerce.number().int().min(0).default(0),
        })
        .parse(request.query);

      const rows = await productService.listProducts(request.authUser.shopId, {
        search: q.search,
        categoryId: q.categoryId,
        brandId: q.brandId,
        active: q.active,
        limit: q.limit,
        offset: q.offset,
      });

      return reply.send({
        items: rows.map((r) => projectProductSummary(r as unknown as Row)),
        limit: q.limit,
        offset: q.offset,
      });
    }),
  );

  app.get(
    '/products/:id',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'products:read');
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const row = await productService.getProductById(request.authUser.shopId, id);
      if (!row) throw AppError.notFound('Product not found');
      return reply.send(projectProduct(row as unknown as Row));
    }),
  );

  /** Fields an agent may set. Cost, opening stock, bundles and scan profiles stay dashboard-only. */
  const productCreateSchema = z
    .object({
      sku: z.string().trim().min(1).max(120),
      name: z.string().trim().min(1),
      barcode: z.string().trim().max(128).nullable().optional(),
      categoryId: z.string().uuid().nullable().optional(),
      brandId: z.string().uuid().nullable().optional(),
      uomId: z.string().uuid().nullable().optional(),
      trackingMode: z.enum(['SERIALIZED', 'QUANTITY']),
      listPrice: z
        .string()
        .regex(/^\d+(\.\d{1,2})?$/, 'Use a decimal string like "1250.00"')
        .optional(),
      minStockLevel: z.number().int().min(0).optional(),
      active: z.boolean().optional(),
      inventoryTracked: z.boolean().optional(),
      metadata: z.record(z.unknown()).optional(),
      website: z
        .object({
          visible: z.boolean().optional(),
          slug: z.string().min(1).nullable().optional(),
          shortDescription: z.string().nullable().optional(),
          longDescription: z.string().nullable().optional(),
        })
        .optional(),
    })
    .strict();

  app.post(
    '/products',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'products:write');
      const body = productCreateSchema.parse(request.body);
      const row = await productService.createProduct(request.authUser.shopId, {
        ...body,
        // The token itself is not a user row; only a real creator id may be stamped.
        createdByUserId: request.apiToken?.createdByUserId ?? null,
      });
      return reply.status(201).send(projectProduct(row as unknown as Row));
    }),
  );

  const productPatchSchema = productCreateSchema
    .partial()
    .refine((b) => Object.keys(b).length > 0, { message: 'Send at least one field to update.' });

  app.patch(
    '/products/:id',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'products:write');
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = productPatchSchema.parse(request.body);
      const row = await productService.updateProduct(request.authUser.shopId, id, body);
      return reply.send(projectProduct(row as unknown as Row));
    }),
  );

  // ─── Website profile (storefront content) ────────────────────────────────

  app.get(
    '/products/:id/website',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'website:read');
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const out = await websiteProducts.getWebsiteProductDetail(request.authUser.shopId, id);
      return reply.send(out);
    }),
  );

  const websitePatchSchema = z
    .object({
      visible: z.boolean().optional(),
      /** Storefront H1. Blank/null falls back to the product name. */
      webTitle: z.string().nullable().optional(),
      seoSlug: z.string().nullable().optional(),
      sortOrder: z.number().int().min(0).optional(),
      featured: z.boolean().optional(),
      shortDescription: z.string().nullable().optional(),
      longDescription: z.string().nullable().optional(),
      metaTitle: z.string().nullable().optional(),
      metaDescription: z.string().nullable().optional(),
      ogImageUrl: z.string().nullable().optional(),
      tags: z.string().nullable().optional(),
      canonicalUrl: z.string().nullable().optional(),
      twitterTitle: z.string().nullable().optional(),
      twitterDescription: z.string().nullable().optional(),
      twitterImageUrl: z.string().nullable().optional(),
    })
    .strict()
    .refine((b) => Object.keys(b).length > 0, { message: 'Send at least one field to update.' });

  app.patch(
    '/products/:id/website',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'website:write');
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = websitePatchSchema.parse(request.body);
      await websiteProducts.patchWebsiteProduct(request.authUser.shopId, id, body);
      // Return the stored profile so the agent can confirm the write without a second call.
      const out = await websiteProducts.getWebsiteProductDetail(request.authUser.shopId, id);
      return reply.send(out);
    }),
  );

  // ─── Website images ──────────────────────────────────────────────────────

  app.get(
    '/products/:id/images',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'website:read');
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const detail = await websiteProducts.getWebsiteProductDetail(request.authUser.shopId, id);
      return reply.send({ items: detail.images });
    }),
  );

  app.post(
    '/products/:id/images',
    { preHandler: [app.authenticateApiToken], bodyLimit: 16 * 1024 * 1024 },
    handle(async (request, reply) => {
      requireScope(request, 'assets:write');
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = z
        .object({
          kind: z.enum(['cover', 'gallery']),
          /** `data:image/…;base64,…` — the server re-encodes and stores it as a shop asset. */
          dataUrl: z.string().min(20),
          altText: z.string().nullable().optional(),
        })
        .strict()
        .parse(request.body);

      const out = await websiteProducts.addWebsiteProductImage(
        request.authUser.shopId,
        id,
        body,
      );
      return reply.status(201).send(out);
    }),
  );

  /** Confirms the image really belongs to `:id` before touching it (ids are shop-wide, not product-scoped). */
  async function assertImageBelongsToProduct(shopId: string, productId: string, imageId: string) {
    const detail = await websiteProducts.getWebsiteProductDetail(shopId, productId);
    const hit = detail.images.find((img) => img.id === imageId);
    if (!hit) throw AppError.notFound('Image not found for this product');
    return hit;
  }

  app.patch(
    '/products/:id/images/:imageId',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'assets:write');
      const { id, imageId } = z
        .object({ id: z.string().uuid(), imageId: z.string().uuid() })
        .parse(request.params);
      const body = z
        .object({
          altText: z.string().nullable().optional(),
          sortOrder: z.number().int().min(0).optional(),
          isActive: z.boolean().optional(),
        })
        .strict()
        .refine((b) => Object.keys(b).length > 0, { message: 'Send at least one field to update.' })
        .parse(request.body);

      await assertImageBelongsToProduct(request.authUser.shopId, id, imageId);
      await websiteProducts.patchWebsiteProductImage(request.authUser.shopId, imageId, body);
      const detail = await websiteProducts.getWebsiteProductDetail(request.authUser.shopId, id);
      return reply.send({ items: detail.images });
    }),
  );

  app.delete(
    '/products/:id/images/:imageId',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'assets:write');
      const { id, imageId } = z
        .object({ id: z.string().uuid(), imageId: z.string().uuid() })
        .parse(request.params);
      await assertImageBelongsToProduct(request.authUser.shopId, id, imageId);
      const out = await websiteProducts.deleteWebsiteProductImage(
        request.authUser.shopId,
        imageId,
      );
      return reply.send(out);
    }),
  );

  // ─── Taxonomy: categories & brands ───────────────────────────────────────
  //
  // Brands are gated by the `categories:*` scopes: a brand is part of the same taxonomy screen in
  // the dashboard, and a separate `brands:*` pair would only fragment every integration's token.

  function projectCategory(row: Row) {
    return {
      id: asText(row.id),
      name: asText(row.name),
      parentId: asText(row.parentId),
      sortOrder: Number(row.sortOrder ?? 0) || 0,
      isActive: row.isActive !== false,
      createdAt: asIso(row.createdAt),
      updatedAt: asIso(row.updatedAt),
    };
  }

  function projectBrand(row: Row) {
    return {
      id: asText(row.id),
      name: asText(row.name),
      isActive: row.isActive !== false,
      createdAt: asIso(row.createdAt),
      updatedAt: asIso(row.updatedAt),
    };
  }

  app.get(
    '/categories',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'categories:read');
      const rows = await catalog.listCategories(request.authUser.shopId);
      return reply.send({ items: rows.map((r) => projectCategory(r as unknown as Row)) });
    }),
  );

  app.post(
    '/categories',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'categories:write');
      const body = z
        .object({
          name: z.string().trim().min(1),
          parentId: z.string().uuid().nullable().optional(),
          sortOrder: z.number().int().optional(),
        })
        .strict()
        .parse(request.body);
      const row = await catalog.createCategory(request.authUser.shopId, body);
      return reply.status(201).send(projectCategory(row as unknown as Row));
    }),
  );

  /**
   * `isActive: false` cascades: the whole subtree under this category is deactivated too, because a
   * product may not sit under an inactive parent. Re-activating this node does **not** re-activate
   * its children — they must be switched back on individually. The docs call this out explicitly.
   */
  app.patch(
    '/categories/:id',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'categories:write');
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = z
        .object({
          name: z.string().trim().min(1).optional(),
          parentId: z.string().uuid().nullable().optional(),
          sortOrder: z.number().int().optional(),
          isActive: z.boolean().optional(),
        })
        .strict()
        .refine((b) => Object.keys(b).length > 0, { message: 'Send at least one field to update.' })
        .parse(request.body);
      const row = await catalog.updateCategory(request.authUser.shopId, id, body);
      return reply.status(200).send(projectCategory(row as unknown as Row));
    }),
  );

  // Categories and brands are deactivated, never deleted: products keep their history and the
  // merchant can switch a node back on. A hard DELETE would silently orphan catalog data.
  app.delete(
    '/categories/:id',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'categories:write');
      z.object({ id: z.string().uuid() }).parse(request.params);
      // `Allow` is required on a 405 (RFC 9110): agents read it to learn which verbs exist.
      return reply
        .header('Allow', 'GET, PATCH')
        .status(405)
        .send({
          code: 'METHOD_NOT_ALLOWED',
          message:
            'Categories cannot be deleted. PATCH this resource with { "isActive": false } to deactivate it.',
        });
    }),
  );

  app.get(
    '/brands',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'categories:read');
      const rows = await catalog.listBrands(request.authUser.shopId);
      return reply.send({ items: rows.map((r) => projectBrand(r as unknown as Row)) });
    }),
  );

  app.post(
    '/brands',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'categories:write');
      const body = z
        .object({ name: z.string().trim().min(1) })
        .strict()
        .parse(request.body);

      // Brand names are unique per shop (case-insensitive). Checking first turns the raw index
      // violation into a message that names the brand; the 23505 mapping in `handle()` still covers
      // the race.
      const existing = await catalog.listBrands(request.authUser.shopId);
      const clash = existing.find(
        (brand) => brand.name.trim().toLowerCase() === body.name.trim().toLowerCase(),
      );
      if (clash) {
        throw AppError.conflict(`A brand named "${clash.name}" already exists in this shop.`, {
          existingBrandId: clash.id,
        });
      }

      const row = await catalog.createBrand(request.authUser.shopId, body);
      return reply.status(201).send(projectBrand(row as unknown as Row));
    }),
  );

  app.patch(
    '/brands/:id',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'categories:write');
      const { id } = z.object({ id: z.string().uuid() }).parse(request.params);
      const body = z
        .object({
          name: z.string().trim().min(1).optional(),
          isActive: z.boolean().optional(),
        })
        .strict()
        .refine((b) => Object.keys(b).length > 0, { message: 'Send at least one field to update.' })
        .parse(request.body);
      const row = await catalog.updateBrand(request.authUser.shopId, id, body);
      return reply.status(200).send(projectBrand(row as unknown as Row));
    }),
  );

  app.delete(
    '/brands/:id',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'categories:write');
      z.object({ id: z.string().uuid() }).parse(request.params);
      return reply
        .header('Allow', 'GET, PATCH')
        .status(405)
        .send({
          code: 'METHOD_NOT_ALLOWED',
          message:
            'Brands cannot be deleted. PATCH this resource with { "isActive": false } to deactivate it.',
        });
    }),
  );

  // ─── Units of measure (read-only) ─────────────────────────────────────────

  /**
   * `uomId` is an accepted input on product create/edit, so the ids have to be discoverable —
   * otherwise the field can only be filled by guessing. Units themselves are managed in the
   * dashboard (Settings → Units): no documented agent use case needs to create them, and a
   * write endpoint would let an integration break unit labels other screens depend on.
   */
  app.get(
    '/uoms',
    { preHandler: [app.authenticateApiToken] },
    handle(async (request, reply) => {
      requireScope(request, 'categories:read');
      const rows = await uomService.listUoms(request.authUser.shopId);
      return reply.send({
        items: rows.map((r) => ({
          id: r.id,
          name: r.name,
          symbol: asText(r.symbol),
          isActive: r.isActive !== false,
          createdAt: asIso(r.createdAt),
          updatedAt: asIso(r.updatedAt),
        })),
      });
    }),
  );
}
