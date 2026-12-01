/**
 * Shop website assets are stored under a per-shop directory keyed by the shop's
 * database id (UUID), while public URLs are keyed by the shop slug:
 *
 *   backend/storage/shop-website-assets/<shops.id>/<asset key>
 *   /api/v1/public/shops/<shops.slug>/assets/<asset key>
 *
 * Keep this module free of hardcoded shop ids or slugs so every shop resolves
 * its own directory at runtime.
 */

export const SHOP_ASSET_KEY_RE =
  /^(logo|slider|product|productdesc)_[A-Za-z0-9_-]{1,160}\.(png|jpg|webp)$/;

const PUBLIC_ASSET_PATH_RE = /^\/api\/v1\/public\/shops\/[^/]+\/assets\/([^/?#]+)\/?$/;

export function buildShopAssetUrl(shopSlug: string, key: string): string {
  return `/api/v1/public/shops/${encodeURIComponent(shopSlug)}/assets/${encodeURIComponent(key)}`;
}

function pathnameOf(raw: string): string {
  if (raw.startsWith('/')) return raw.split(/[?#]/, 1)[0]!;
  try {
    return new URL(raw).pathname;
  } catch {
    return `/${raw.replace(/^\/+/, '').split(/[?#]/, 1)[0]!}`;
  }
}

/**
 * Rewrites known asset URL shapes to the current shop's public asset route.
 *
 * - `/api/v1/public/shops/<any-shop>/assets/<key>` -> current shop slug
 * - `/<current-shop>-seo/products/<seo-slug>.webp` -> current shop asset route
 *
 * Unrelated URLs are returned unchanged.
 */
export function normalizeShopAssetUrl(
  url: string | null | undefined,
  shopSlug: string,
): string | null {
  if (!url) return null;
  const s = String(url).trim();
  if (!s) return null;

  const slug = shopSlug.trim();
  if (!slug) return s;

  const path = pathnameOf(s);

  const publicMatch = PUBLIC_ASSET_PATH_RE.exec(path);
  if (publicMatch) {
    let key = publicMatch[1]!;
    try {
      key = decodeURIComponent(key);
    } catch {
      return s;
    }
    return SHOP_ASSET_KEY_RE.test(key) ? buildShopAssetUrl(slug, key) : s;
  }

  // Legacy SEO rollout URLs looked like /<shop-slug>-seo/products/<slug>.webp.
  // Derive the prefix from the current shop, never hardcode the shop name.
  const legacyPrefix = `/${slug.toLowerCase()}-seo/products/`;
  if (path.toLowerCase().startsWith(legacyPrefix)) {
    const file = path.slice(legacyPrefix.length);
    const match = /^([A-Za-z0-9_-]+)\.(png|jpg|webp)$/i.exec(file);
    if (!match) return s;
    const stem = match[1]!;
    const ext = match[2]!.toLowerCase();
    const key = `${stem.startsWith('product_') ? stem : `product_${stem}`}.${ext}`;
    return SHOP_ASSET_KEY_RE.test(key) ? buildShopAssetUrl(slug, key) : s;
  }

  return s;
}
