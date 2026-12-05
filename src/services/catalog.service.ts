import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '../db/client.js';
import { brands, categories } from '../db/schema/index.js';
import { AppError } from '../lib/errors.js';

/**
 * Self-and-descendants walk used by the deactivation cascade.
 *
 * `visited` is what keeps a corrupted tree (a cycle written before the parent check existed) from
 * recursing forever — the API must fail closed, not hang the event loop.
 */
function collectSelfAndDescendantIds(
  rows: Array<{ id: string; parentId: string | null }>,
  rootId: string,
): string[] {
  const ids: string[] = [];
  const visited = new Set<string>();
  function walk(cid: string) {
    if (visited.has(cid)) return;
    visited.add(cid);
    ids.push(cid);
    for (const r of rows) {
      if (r.parentId === cid) walk(r.id);
    }
  }
  walk(rootId);
  return ids;
}

async function loadCategoryTree(shopId: string) {
  return db
    .select({ id: categories.id, parentId: categories.parentId })
    .from(categories)
    .where(eq(categories.shopId, shopId));
}

export async function listCategories(shopId: string) {
  return db
    .select()
    .from(categories)
    .where(eq(categories.shopId, shopId))
    .orderBy(asc(categories.sortOrder), asc(categories.name));
}

export async function createCategory(
  shopId: string,
  input: { name: string; parentId?: string | null; sortOrder?: number },
) {
  let isActive = true;
  if (input.parentId) {
    const [parent] = await db
      .select()
      .from(categories)
      .where(and(eq(categories.id, input.parentId), eq(categories.shopId, shopId)));
    if (!parent) throw AppError.badRequest('Parent category not found');
    if (!parent.isActive) isActive = false;
  }

  const [row] = await db
    .insert(categories)
    .values({
      shopId,
      name: input.name.trim(),
      parentId: input.parentId ?? null,
      sortOrder: input.sortOrder ?? 0,
      isActive,
    })
    .returning();

  if (!row) throw AppError.conflict('Could not create category');
  return row;
}

export async function listBrands(shopId: string) {
  return db
    .select()
    .from(brands)
    .where(eq(brands.shopId, shopId))
    .orderBy(asc(brands.name));
}

export async function createBrand(shopId: string, input: { name: string }) {
  const [row] = await db
    .insert(brands)
    .values({
      shopId,
      name: input.name.trim(),
      isActive: true,
    })
    .returning();

  if (!row) throw AppError.conflict('Could not create brand');
  return row;
}

export async function updateCategory(
  shopId: string,
  id: string,
  patch: {
    name?: string;
    parentId?: string | null;
    sortOrder?: number;
    isActive?: boolean;
  },
) {
  const [existing] = await db
    .select()
    .from(categories)
    .where(and(eq(categories.id, id), eq(categories.shopId, shopId)));
  if (!existing) throw AppError.notFound('Category not found');

  // A parent must be a category of *this* shop, and it must not be this node or one of its own
  // descendants: either would detach the subtree from the root and make the deactivation cascade
  // recurse forever. Same rule the dashboard form relies on.
  let tree: Array<{ id: string; parentId: string | null }> | null = null;
  if (patch.parentId !== undefined && patch.parentId !== null) {
    tree = await loadCategoryTree(shopId);
    if (!tree.some((c) => c.id === patch.parentId)) {
      throw AppError.badRequest('Parent category not found');
    }
    if (patch.parentId === id) {
      throw AppError.badRequest('A category cannot be its own parent');
    }
    if (collectSelfAndDescendantIds(tree, id).includes(patch.parentId)) {
      throw AppError.badRequest(
        'A category cannot be moved under one of its own subcategories',
        { categoryId: id, parentId: patch.parentId },
      );
    }
  }

  if (patch.isActive === false) {
    tree ??= await loadCategoryTree(shopId);
    const subtreeIds = collectSelfAndDescendantIds(tree, id);

    await db
      .update(categories)
      .set({ isActive: false, updatedAt: new Date() })
      .where(and(eq(categories.shopId, shopId), inArray(categories.id, subtreeIds)));

    const meta: { name?: string; parentId?: string | null; sortOrder?: number } = {};
    if (patch.name !== undefined) meta.name = patch.name;
    if (patch.parentId !== undefined) meta.parentId = patch.parentId;
    if (patch.sortOrder !== undefined) meta.sortOrder = patch.sortOrder;
    if (Object.keys(meta).length > 0) {
      await db
        .update(categories)
        .set({ ...meta, updatedAt: new Date() })
        .where(and(eq(categories.id, id), eq(categories.shopId, shopId)));
    }

    const [row] = await db
      .select()
      .from(categories)
      .where(and(eq(categories.id, id), eq(categories.shopId, shopId)));
    if (!row) throw AppError.notFound('Category not found');
    return row;
  }

  const setObj: Partial<typeof categories.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) setObj.name = patch.name;
  if (patch.parentId !== undefined) setObj.parentId = patch.parentId;
  if (patch.sortOrder !== undefined) setObj.sortOrder = patch.sortOrder;
  if (patch.isActive === true) setObj.isActive = true;

  const [row] = await db
    .update(categories)
    .set(setObj)
    .where(and(eq(categories.id, id), eq(categories.shopId, shopId)))
    .returning();

  if (!row) throw AppError.notFound('Category not found');
  return row;
}

export async function updateBrand(
  shopId: string,
  id: string,
  patch: { name?: string; isActive?: boolean },
) {
  const setObj: Partial<typeof brands.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) setObj.name = patch.name;
  if (patch.isActive !== undefined) setObj.isActive = patch.isActive;

  const [row] = await db
    .update(brands)
    .set(setObj)
    .where(and(eq(brands.id, id), eq(brands.shopId, shopId)))
    .returning();

  if (!row) throw AppError.notFound('Brand not found');
  return row;
}
