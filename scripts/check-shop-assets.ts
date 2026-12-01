/**
 * Verifies that every website image URL referenced by the database resolves to
 * a file the public asset route can actually serve.
 *
 * Why this exists: `readShopWebsiteAssetBySlug` looks for
 * `backend/storage/shop-website-assets/<shops.id>/<key>` first, then the
 * repo-bundled `backend/seed/shop-website-assets/<shops.slug>/<key>`, and only
 * then falls back to a generated "No Photo" placeholder. A key that exists in
 * neither directory therefore renders as a placeholder — exactly the symptom
 * that made product/branding images look broken after a backend-only deploy
 * (the placeholder used to be a hard 404).
 *
 * Usage (from `backend/`):
 *   npm run db:check-assets                      # every shop with a slug
 *   npm run db:check-assets -- --shop nuntel     # one shop
 *   npm run db:check-assets -- --verbose         # also list resolved keys
 *   DATABASE_URL=postgres://… npm run db:check-assets
 *
 * Exit code: 0 when every referenced key resolves, 1 when any key would fall
 * back to the placeholder or is still a legacy storefront-local URL
 * (`/<slug>-seo/products/<seo-slug>.webp` → run
 * `docs/sql/050_storefront_asset_url_cleanup.sql`).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import pg from 'pg';

config();

/** `backend/scripts/` → `backend/`. */
const BACKEND_ROOT = fileURLToPath(new URL('..', import.meta.url));
const STORAGE_DIR = join(BACKEND_ROOT, 'storage', 'shop-website-assets');
const SEED_DIR = join(BACKEND_ROOT, 'seed', 'shop-website-assets');

/** Mirrors `SHOP_ASSET_KEY_RE` in `src/lib/shop-asset-url.ts`. */
const SHOP_ASSET_KEY_RE = /^(logo|slider|product|productdesc)_[A-Za-z0-9_-]{1,160}\.(png|jpg|webp)$/;

/** `/api/v1/public/shops/<any-shop>/assets/<key>` — relative or absolute. */
const ASSET_URL_RE = /\/api\/v1\/public\/shops\/[^/?#"\s]+\/assets\/([^/?#"\s\\]+)/;

/** Legacy storefront-local path from the one-off SEO rollout. */
const LEGACY_SEO_RE = /\/([A-Za-z0-9_-]+)-seo\/products\/([A-Za-z0-9_-]+)\.(png|jpg|webp)/;

/** Same shape, but global — `String#matchAll` rejects a non-global regex. */
const LEGACY_SEO_GLOBAL_RE = /\/([A-Za-z0-9_-]+)-seo\/products\/[A-Za-z0-9_-]+\.(png|jpg|webp)/g;

type Resolution = 'storage' | 'seed' | 'placeholder';

interface Reference {
  /** Where the URL came from: `product_website_images.url`, `shops.settings`, … */
  source: string;
  url: string;
  key: string | null;
  legacy: boolean;
  resolution: Resolution | null;
}

interface ShopReport {
  id: string;
  slug: string;
  name: string;
  references: Reference[];
}

function assetKeyFromUrl(url: string): string | null {
  const match = ASSET_URL_RE.exec(url);
  if (!match) return null;
  try {
    const key = decodeURIComponent(match[1]!);
    return SHOP_ASSET_KEY_RE.test(key) ? key : null;
  } catch {
    return null;
  }
}

function resolveKey(shopId: string, slug: string, key: string): Resolution {
  if (existsSync(join(STORAGE_DIR, shopId, key))) return 'storage';
  if (existsSync(join(SEED_DIR, slug, key))) return 'seed';
  return 'placeholder';
}

/** Walks the shop settings JSON blob for any asset URL shape we know about. */
function collectFromSettings(settings: unknown): string[] {
  if (!settings) return [];
  const raw = JSON.stringify(settings);
  if (!raw) return [];
  const found: string[] = [];
  for (const match of raw.matchAll(/\/api\/v1\/public\/shops\/[^/?#"\\]+\/assets\/[^/?#"\\]+/g)) {
    found.push(match[0]);
  }
  for (const match of raw.matchAll(LEGACY_SEO_GLOBAL_RE)) {
    found.push(match[0]);
  }
  return [...new Set(found)];
}

/** Mirrors the rewrite in `docs/sql/050_storefront_asset_url_cleanup.sql`. */
function suggestedFix(shopSlug: string, url: string): string | null {
  const match = LEGACY_SEO_RE.exec(url);
  if (!match) return null;
  const stem = match[2]!;
  const ext = match[3]!.toLowerCase();
  const key = `${stem.startsWith('product_') ? stem : `product_${stem}`}.${ext}`;
  return `/api/v1/public/shops/${encodeURIComponent(shopSlug)}/assets/${key}`;
}

async function main() {
  const args = process.argv.slice(2);
  const verbose = args.includes('--verbose');
  const shopFlag = args.indexOf('--shop');
  const onlyShop = shopFlag >= 0 ? args[shopFlag + 1]?.trim().toLowerCase() : undefined;

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set. Add it to backend/.env or pass it inline.');
  }

  const pool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 10_000 });
  try {
    const client = await pool.connect();
    try {
      const shops = await client.query<{ id: string; slug: string; name: string; settings: unknown }>(
        `SELECT id, slug, name, settings FROM public.shops WHERE slug IS NOT NULL ORDER BY slug`,
      );

      const reports: ShopReport[] = [];
      for (const shop of shops.rows) {
        if (onlyShop && shop.slug.toLowerCase() !== onlyShop) continue;
        const references: Reference[] = [];

        const images = await client.query<{ url: string }>(
          `SELECT url FROM public.product_website_images WHERE shop_id = $1 AND url IS NOT NULL`,
          [shop.id],
        );
        for (const row of images.rows) {
          const key = assetKeyFromUrl(row.url);
          references.push({
            source: 'product_website_images.url',
            url: row.url,
            key,
            legacy: LEGACY_SEO_RE.test(row.url),
            resolution: key ? resolveKey(shop.id, shop.slug, key) : null,
          });
        }

        const profiles = await client.query<{
          og_image_url: string | null;
          twitter_image_url: string | null;
        }>(
          `SELECT og_image_url, twitter_image_url FROM public.product_website_profiles WHERE shop_id = $1`,
          [shop.id],
        );
        for (const row of profiles.rows) {
          const columns = [
            ['product_website_profiles.og_image_url', row.og_image_url],
            ['product_website_profiles.twitter_image_url', row.twitter_image_url],
          ] as const;
          for (const [column, value] of columns) {
            if (!value) continue;
            const key = assetKeyFromUrl(value);
            references.push({
              source: column,
              url: value,
              key,
              legacy: LEGACY_SEO_RE.test(value),
              resolution: key ? resolveKey(shop.id, shop.slug, key) : null,
            });
          }
        }

        for (const url of collectFromSettings(shop.settings)) {
          const key = assetKeyFromUrl(url);
          references.push({
            source: 'shops.settings',
            url,
            key,
            legacy: LEGACY_SEO_RE.test(url),
            resolution: key ? resolveKey(shop.id, shop.slug, key) : null,
          });
        }

        reports.push({ id: shop.id, slug: shop.slug, name: shop.name, references });
      }

      let failures = 0;
      console.log(`Storage : ${STORAGE_DIR}`);
      console.log(`Seed    : ${SEED_DIR}`);
      console.log('');

      for (const report of reports) {
        const counts = { storage: 0, seed: 0, placeholder: 0, legacy: 0, unparsed: 0 };
        for (const ref of report.references) {
          if (ref.legacy) counts.legacy += 1;
          if (!ref.key) {
            if (!ref.legacy) counts.unparsed += 1;
            continue;
          }
          counts[ref.resolution ?? 'placeholder'] += 1;
        }

        const problems = report.references.filter(
          (ref) => ref.legacy || ref.resolution === 'placeholder' || (!ref.key && !ref.legacy),
        );

        console.log(
          `${report.slug} (${report.id}) — ${report.references.length} references: ` +
            `${counts.storage} storage, ${counts.seed} seed, ${counts.placeholder} placeholder, ` +
            `${counts.legacy} legacy URL, ${counts.unparsed} unrecognised`,
        );

        if (verbose) {
          for (const ref of report.references) {
            const where = ref.resolution ?? 'unrecognised';
            console.log(`  · ${where.padEnd(12)} ${ref.key ?? ref.url}  [${ref.source}]`);
          }
        }

        if (problems.length === 0) {
          console.log('  OK — every referenced asset resolves to a file.');
        } else {
          failures += problems.length;
          for (const ref of problems) {
            if (ref.legacy) {
              console.log(`  ✗ legacy URL   ${ref.url}  [${ref.source}]`);
              const fix = suggestedFix(report.slug, ref.url);
              if (fix) console.log(`      → expected ${fix}`);
            } else if (!ref.key) {
              console.log(`  ✗ unrecognised ${ref.url}  [${ref.source}]`);
            } else {
              console.log(`  ✗ placeholder  ${ref.key}  [${ref.source}]`);
              console.log(
                `      → add the file to storage/${report.id}/${ref.key} (runtime) or seed/${report.slug}/${ref.key} (deploy-safe)`,
              );
            }
          }
        }
        console.log('');
      }

      if (reports.length === 0) {
        console.log('No shops matched. Nothing to check.');
      } else if (failures === 0) {
        console.log('All referenced website assets resolve to a file.');
      } else {
        console.log(`${failures} reference(s) would render a placeholder or need a URL rewrite:`);
        console.log(
          '  - legacy `/‹slug›-seo/products/…` URLs: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/sql/050_storefront_asset_url_cleanup.sql',
        );
        console.log(
          '  - missing files: copy them into storage/<shop id>/ (runtime) or seed/<shop slug>/ (deploy-safe)',
        );
      }

      process.exitCode = failures === 0 ? 0 : 1;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
