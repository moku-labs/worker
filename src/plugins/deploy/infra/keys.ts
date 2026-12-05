/**
 * @file deploy plugin — lookup keys for the infra preflight index.
 *
 * Kept in its own file (not in `cloudflare.ts`) so test files that mock the whole Cloudflare client
 * still get the real key function. Node-only; never imported by the runtime Worker bundle.
 */

/**
 * The key an R2 bucket is indexed under in the preflight: its bare name for a default-jurisdiction
 * bucket, `<jurisdiction>:<name>` otherwise (":" cannot occur in a bucket name, so the two can never
 * collide). A bucket of the same name in another jurisdiction is a different bucket.
 *
 * @param name - The stage-qualified bucket name.
 * @param jurisdiction - The bucket's jurisdiction; `undefined` or `"default"` for the default one.
 * @returns The index key.
 * @example
 * ```ts
 * r2Key("kitto-assets");        // "kitto-assets"
 * r2Key("kitto-assets", "eu");  // "eu:kitto-assets"
 * ```
 */
export const r2Key = (name: string, jurisdiction?: string): string =>
  jurisdiction === undefined || jurisdiction === "default" ? name : `${jurisdiction}:${name}`;
