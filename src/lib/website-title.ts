const BENGALI_RE = /[\u0980-\u09FF]/;

/**
 * Resolve the customer-facing storefront H1 / listing title.
 *
 * `products.name` is the source of truth and may hold the merchant's full
 * Bengali + English name. `product_website_profiles.web_title` can override it,
 * but an older SEO import sometimes stored only the English half. In that case
 * the English-only override is ignored so the Bengali name never disappears
 * from the storefront. A blank or missing override also falls back to the name.
 */
export function resolveWebsiteTitle(name: string, webTitle: string | null | undefined): string {
  const fullName = (name ?? '').trim();
  const override = (webTitle ?? '').trim();
  if (fullName && BENGALI_RE.test(fullName) && !BENGALI_RE.test(override)) {
    return fullName;
  }
  return override || fullName;
}
