import { mkdir, writeFile, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nanoid } from 'nanoid';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { shopWebsiteAssets, shops } from '../db/schema/index.js';
import { AppError } from '../lib/errors.js';
import { buildShopAssetUrl, SHOP_ASSET_KEY_RE } from '../lib/shop-asset-url.js';

const BACKEND_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const STORAGE_DIR = join(BACKEND_ROOT, 'storage', 'shop-website-assets');

/**
 * Read-only asset set keyed by shop slug, shipped **with the deployment**:
 *
 *   backend/seed/shop-website-assets/<shops.slug>/<asset key>
 *
 * Neither `storage/` nor this directory is tracked by git (see
 * `backend/.gitignore`): `storage/` holds per-environment uploads and the seed
 * set travels as a release artifact (`npm run assets:pack` / `assets:unpack`).
 * Seeded images act as a read-through fallback and are never written to.
 */
const SEED_DIR = join(BACKEND_ROOT, 'seed', 'shop-website-assets');

/** Per-shop storage directory, keyed by the shop's database id (UUID). */
export function getShopWebsiteAssetDir(shopId: string): string {
  return join(STORAGE_DIR, shopId);
}

/** Per-shop bundled seed directory, keyed by the shop slug. */
export function getShopWebsiteSeedDir(shopSlug: string): string {
  return join(SEED_DIR, shopSlug.trim().toLowerCase());
}

const ALLOWED_MIME: Record<string, true> = {
  'image/png': true,
  'image/jpeg': true,
  'image/webp': true,
};

export type WebsiteAssetKind = 'logo' | 'slider' | 'product' | 'productdesc';

function parseDataUrl(dataUrl: string): { mime: string; bytes: Buffer } {
  const s = dataUrl.trim();
  const m = /^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/.exec(s);
  if (!m) throw AppError.badRequest('Invalid dataUrl (expected base64 data URL)');
  const mime = m[1]!;
  const b64 = m[2]!;
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.length === 0) throw AppError.badRequest('Empty upload');
  return { mime, bytes };
}

export async function uploadShopWebsiteAsset(input: {
  shopId: string;
  kind: WebsiteAssetKind;
  dataUrl: string;
}) {
  const [shop] = await db
    .select({ id: shops.id, slug: shops.slug })
    .from(shops)
    .where(eq(shops.id, input.shopId))
    .limit(1);
  if (!shop) throw AppError.notFound('Shop not found');
  if (!shop.slug) throw AppError.conflict('Set a shop slug before uploading website assets');

  const { mime, bytes } = parseDataUrl(input.dataUrl);
  if (!ALLOWED_MIME[mime]) throw AppError.badRequest('Only PNG/JPEG/WEBP supported');

  // 10MB cap (base64 is larger in transit; this cap is on decoded bytes)
  if (bytes.length > 10 * 1024 * 1024) {
    throw AppError.badRequest('Image too large (max 10MB)');
  }

  // Always store as optimized WEBP.
  const optimized = await toWebp(bytes);
  const key = `${input.kind}_${nanoid(16)}.webp`;
  const dir = getShopWebsiteAssetDir(input.shopId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, key), optimized);

  await db.insert(shopWebsiteAssets).values({
    shopId: input.shopId,
    kind: input.kind,
    key,
    mime: 'image/webp',
    bytes: optimized.length,
  });

  return {
    key,
    url: buildShopAssetUrl(shop.slug, key),
    mime: 'image/webp',
    bytes: optimized.length,
  };
}

/**
 * Re-encodes an accepted bitmap as WEBP.
 *
 * The two failure modes are deliberately kept apart: a missing/unusable `sharp` install is an
 * operator problem (500 `INTERNAL_ERROR`), while bytes `sharp` cannot decode are the caller's
 * problem (400 `BAD_REQUEST`). Reporting both as "optimizer not available" with a 409 told an agent
 * to install a server dependency it cannot install, and looked like a duplicate-slug conflict.
 */
async function toWebp(input: Buffer): Promise<Buffer> {
  let sharp: (typeof import('sharp'))['default'];
  try {
    // Lazy import keeps startup fast; requires `sharp` dependency.
    ({ default: sharp } = await import('sharp'));
  } catch {
    throw AppError.internal(
      'Image optimizer is unavailable on the server. Install backend dependency: sharp',
    );
  }
  try {
    return await sharp(input).webp({ quality: 82 }).toBuffer();
  } catch {
    throw AppError.badRequest('That image could not be read. Send a valid PNG, JPEG, or WEBP data URL.');
  }
}

export type ShopWebsiteAssetSource = 'storage' | 'seed' | 'placeholder';

/**
 * Brand-neutral "no photo" tile, served instead of a hard 404 when an asset key
 * is referenced by the DB but the file is absent from both `storage/` and
 * `seed/`. Keeps the storefront free of broken-image icons without pretending a
 * missing product photo exists.
 */
function placeholderSvg(shopName: string): Buffer {
  const escape = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  const label = escape(shopName.trim() || 'Product');
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 800" width="800" height="800" role="img" aria-label="${label} image unavailable">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="#f8fafc"/><stop offset="1" stop-color="#eef2f6"/></linearGradient></defs>` +
      `<rect width="800" height="800" fill="url(#g)"/>` +
      `<g fill="none" stroke="#cbd5e1" stroke-width="14" stroke-linecap="round" stroke-linejoin="round">` +
      `<rect x="250" y="280" width="300" height="240" rx="28"/>` +
      `<circle cx="330" cy="350" r="20"/>` +
      `<path d="M272 486l86-84 62 58 46-42 62 68"/></g>` +
      `<text x="400" y="600" text-anchor="middle" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif" font-size="30" font-weight="600" fill="#94a3b8">No Photo</text>` +
      `</svg>`,
    'utf8',
  );
}

export async function readShopWebsiteAssetBySlug(input: {
  shopSlug: string;
  key: string;
}): Promise<{
  mime: string;
  bytes: Buffer;
  source: ShopWebsiteAssetSource;
  /** `null` means the caller should keep its default (long, immutable) caching. */
  cacheSeconds: number | null;
}> {
  const normalized = input.shopSlug.trim().toLowerCase();
  const [shop] = await db
    .select({ id: shops.id, slug: shops.slug, name: shops.name })
    .from(shops)
    .where(eq(shops.slug, normalized))
    .limit(1);
  if (!shop) throw AppError.notFound('Shop not found');

  // Strict key allowlist (prevents path traversal) while allowing short,
  // human-readable SEO keys such as product_eno.webp.
  if (!SHOP_ASSET_KEY_RE.test(input.key)) {
    throw AppError.notFound('Asset not found');
  }

  const ext = input.key.split('.').pop() ?? '';
  const mime =
    ext === 'png'
      ? 'image/png'
      : ext === 'jpg'
        ? 'image/jpeg'
        : ext === 'webp'
          ? 'image/webp'
          : 'application/octet-stream';

  // 1) Environment storage (uploads) — authoritative when present.
  try {
    const bytes = await readFile(join(getShopWebsiteAssetDir(shop.id), input.key));
    return { mime, bytes, source: 'storage', cacheSeconds: null };
  } catch {
    // fall through to the bundled seed set
  }

  // 2) Bundled seed set — survives a deploy that ships without `storage/`.
  try {
    const bytes = await readFile(join(getShopWebsiteSeedDir(shop.slug ?? normalized), input.key));
    return { mime, bytes, source: 'seed', cacheSeconds: null };
  } catch {
    // fall through to the placeholder
  }

  // 3) Placeholder for product imagery only; brand assets (logo/slider) must
  //    stay 404 so a shop never renders a fake logo.
  if (input.key.startsWith('product_') || input.key.startsWith('productdesc_')) {
    return {
      mime: 'image/svg+xml',
      bytes: placeholderSvg(shop.name ?? ''),
      source: 'placeholder',
      cacheSeconds: 300,
    };
  }

  throw AppError.notFound('Asset not found');
}

export async function deleteShopWebsiteAssetFile(input: { shopId: string; key: string }) {
  if (!SHOP_ASSET_KEY_RE.test(input.key)) {
    return { ok: true as const };
  }
  const filePath = join(getShopWebsiteAssetDir(input.shopId), input.key);
  try {
    await unlink(filePath);
  } catch {
    // ignore missing/unlink failures (DB is source of truth)
  }
  return { ok: true as const };
}

export async function deleteShopWebsiteAsset(input: { shopId: string; key: string }) {
  if (!SHOP_ASSET_KEY_RE.test(input.key)) {
    return { ok: true as const };
  }
  await db
    .delete(shopWebsiteAssets)
    .where(and(eq(shopWebsiteAssets.shopId, input.shopId), eq(shopWebsiteAssets.key, input.key)));
  await deleteShopWebsiteAssetFile({ shopId: input.shopId, key: input.key });
  return { ok: true as const };
}

