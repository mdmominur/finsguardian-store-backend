# Bundled shop website assets (read-through fallback)
#
# `backend/storage/shop-website-assets/<shops.id>/` is per-environment: uploads and
# one-off restores live only on the machine that created them, so a fresh deploy
# starts empty and every historically referenced image 404s.
#
# This directory fixes that. Each sub-directory is named after a shop **slug** and
# holds the asset files that shop's URLs reference:
#
#   backend/seed/shop-website-assets/<shops.slug>/<key>
#   GET /api/v1/public/shops/<shops.slug>/assets/<key>
#
# Resolution order in `readShopWebsiteAssetBySlug` (services/shop-website-assets.service.ts):
#   1. storage/<shops.id>/<key>     — runtime uploads win
#   2. seed/<shops.slug>/<key>      — this directory
#   3. generated "No Photo" SVG      — product_* / productdesc_* only
#
# Rules
#   - **Not tracked by git.** 150+ binaries per shop belong to the deployment, not
#     the repository (see `backend/.gitignore`). Ship them with the release:
#       npm run assets:pack     # here  → seed-shop-website-assets.tgz
#       npm run assets:unpack   # there → seed/shop-website-assets/<slug>/*
#     Only this README survives a fresh clone, so a server that skips the copy
#     step serves placeholders (product_*) or 404s (logo_*/slider_*).
#   - Read-only. The backend never writes here; uploads always go to `storage/`.
#   - Keys must match `SHOP_ASSET_KEY_RE` (lib/shop-asset-url.ts):
#     logo_*, slider_*, product_*, productdesc_* plus .png/.jpg/.webp.
#   - Prefer the SEO-slug key shape (`product_<seo-slug>.webp`) for product images:
#     that is what `/<shop>-seo/products/<seo-slug>.webp` URLs rewrite to.
#   - Adding a shop: create `<slug>/` and copy the files its DB rows reference.
#
# Verify after editing:
#   cd backend && npm run db:check-assets -- --shop <slug>
