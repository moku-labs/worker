/**
 * @file deploy plugin — Cloudflare REST discovery client (infra preflight).
 *
 * Lists what already exists in a Cloudflare account so the deploy pipeline can create only the
 * missing resources (idempotent provisioning) and recover real ids for existing kv/d1 bindings.
 * Authenticated with the `.env` API token (CLOUDFLARE_API_TOKEN) — never an interactive login.
 * Uses the global `fetch`; node-only, never imported by the runtime Worker bundle.
 */

import type { Jurisdiction } from "../types";
import { r2Key } from "./keys";

const API_BASE = "https://api.cloudflare.com/client/v4";

/** Cloudflare API response envelope (the `result` shape varies per endpoint). */
type CfEnvelope = {
  success: boolean;
  result: unknown;
  errors?: Array<{ message: string }>;
};

/**
 * GET a Cloudflare API path with the bearer token and unwrap the `result`.
 *
 * @param token - The Cloudflare API token (CLOUDFLARE_API_TOKEN).
 * @param path - API path beneath the v4 base (e.g. "/accounts").
 * @param headers - Extra request headers merged over the defaults (e.g. `cf-r2-jurisdiction`).
 * @returns The unwrapped `result` payload, typed by the caller.
 * @throws {Error} When the HTTP request fails or the API reports `success: false`.
 * @example
 * ```ts
 * const accounts = await cfGet<Array<{ id: string }>>(token, "/accounts");
 * ```
 */
const cfGet = async <T>(
  token: string,
  path: string,
  headers: Record<string, string> = {}
): Promise<T> => {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...headers
    }
  });

  const body = (await response.json()) as CfEnvelope;
  if (!response.ok || !body.success) {
    const detail = body.errors?.map(error => error.message).join("; ") || `HTTP ${response.status}`;
    throw new Error(`[worker] Cloudflare API request failed (${path}): ${detail}`);
  }

  return body.result as T;
};

/**
 * Resolve the Cloudflare account (id + display name) accessible to the token. Used when the
 * consumer did not pin CLOUDFLARE_ACCOUNT_ID; the first accessible account is chosen.
 *
 * @param token - The Cloudflare API token.
 * @returns The resolved account id and name.
 * @throws {Error} When the token can access no account.
 * @example
 * ```ts
 * const { id, name } = await resolveAccount(token);
 * ```
 */
export const resolveAccount = async (token: string): Promise<{ id: string; name: string }> => {
  const accounts = await cfGet<Array<{ id: string; name: string }>>(token, "/accounts");
  const first = accounts[0];
  if (!first) {
    throw new Error("[worker] No Cloudflare account is accessible with this API token.");
  }
  return { id: first.id, name: first.name };
};

/**
 * Verify a Cloudflare API token via `GET /user/tokens/verify`. Returns its status (`"active"` for
 * a usable token); throws (via cfGet) when the token is rejected outright (401/invalid).
 *
 * @param token - The Cloudflare API token to verify.
 * @returns The token status string reported by Cloudflare.
 * @throws {Error} When the verify request fails (invalid/expired token).
 * @example
 * ```ts
 * const { status } = await verifyToken(token); // status === "active"
 * ```
 */
export const verifyToken = async (token: string): Promise<{ status: string }> => {
  const result = await cfGet<{ id: string; status: string }>(token, "/user/tokens/verify");
  return { status: result.status };
};

/**
 * Check whether a Worker script of the given name is deployed in the account, via
 * `GET /accounts/{id}/workers/scripts/{name}` (200 → exists, 404 → absent). Used by teardown to
 * target — and report the Durable Objects of — the Worker only when it is actually deployed, so a
 * stage that only ever provisioned data resources does not surface a phantom "worker failed" line.
 *
 * @param token - The Cloudflare API token.
 * @param accountId - The Cloudflare account id the Worker lives under.
 * @param name - The stage-qualified Worker name (e.g. "tracker-worker-dev").
 * @returns True when the Worker script exists, false when Cloudflare reports it absent.
 * @throws {Error} When the request fails for a reason other than a 404 (network/auth).
 * @example
 * ```ts
 * if (await workerExists(token, accountId, "tracker-worker-dev")) { ... }
 * ```
 */
export const workerExists = async (
  token: string,
  accountId: string,
  name: string
): Promise<boolean> => {
  const response = await fetch(`${API_BASE}/accounts/${accountId}/workers/scripts/${name}`, {
    headers: { Authorization: `Bearer ${token}` }
  });

  // 200 → deployed; 404 → not deployed. Anything else (401/403/5xx) is a real error to surface.
  if (response.ok) return true;
  if (response.status === 404) return false;

  const body = (await response.json().catch(() => ({}))) as CfEnvelope;
  const detail = body.errors?.map(error => error.message).join("; ") || `HTTP ${response.status}`;
  throw new Error(`[worker] Cloudflare API request failed (worker exists check): ${detail}`);
};

/**
 * The resource kinds the preflight can list against the Cloudflare API. Durable Objects ship with
 * the Worker script (no account-level listing), so they are never queried.
 */
export type ListableKind = "kv" | "d1" | "r2" | "queue";

/**
 * The set of resources that already exist in the account, indexed for fast lookup:
 * kv/d1 map their identity to the captured id; r2/queue track existence by name.
 */
export type ExistingResources = {
  /** Existing KV namespaces: title → namespace id. */
  kv: Map<string, string>;
  /** Existing D1 databases: name → database id (uuid). */
  d1: Map<string, string>;
  /**
   * Jurisdiction each existing D1 database reports: name → jurisdiction. Only databases whose
   * listing carries a non-empty string `jurisdiction` appear (`null`, absent and `""` are not stored).
   */
  d1Jurisdiction: Map<string, string>;
  /** Existing R2 buckets as {@link r2Key} keys — the bare name for a default bucket, `<j>:<name>` otherwise. */
  r2: Set<string>;
  /** Existing queue names. */
  queue: Set<string>;
};

/** A D1 database as the Cloudflare list reports it. */
type D1ListItem = { uuid: string; name: string; jurisdiction?: string | null };

/** An R2 bucket as the Cloudflare list reports it. */
type R2ListItem = { name: string; jurisdiction?: string };

/**
 * List the R2 buckets once per requested jurisdiction and index each under {@link r2Key}. The R2 list
 * is per jurisdiction: a default request sends no extra header, a jurisdiction sends
 * `cf-r2-jurisdiction`. A bucket's own reported `jurisdiction` wins over the requested one.
 *
 * @param token - The Cloudflare API token.
 * @param base - The account-scoped API path (`/accounts/{id}`).
 * @param jurisdictions - The jurisdictions to list (`undefined` = the default listing).
 * @returns The {@link r2Key} keys of every listed bucket.
 * @throws {Error} When any listing request fails.
 * @example
 * ```ts
 * const keys = await listR2Buckets(token, "/accounts/acc-1", [undefined, "eu"]);
 * ```
 */
const listR2Buckets = async (
  token: string,
  base: string,
  jurisdictions: ReadonlyArray<Jurisdiction | undefined>
): Promise<Set<string>> => {
  const listings = await Promise.all(
    jurisdictions.map(async jurisdiction => {
      const result = await cfGet<{ buckets?: R2ListItem[] }>(
        token,
        `${base}/r2/buckets`,
        jurisdiction === undefined ? {} : { "cf-r2-jurisdiction": jurisdiction }
      );
      return (result.buckets ?? []).map(bucket =>
        r2Key(bucket.name, bucket.jurisdiction ?? jurisdiction)
      );
    })
  );
  return new Set(listings.flat());
};

/**
 * List the resources that already exist in the account, querying ONLY the kinds the app declares
 * (one request per declared kind, in parallel), indexed for the preflight diff. Scoping to the
 * declared kinds keeps the API token minimal — an app with only KV never lists (and so never needs
 * read permission on) D1, R2, or Queues. R2 is listed once per requested jurisdiction.
 *
 * @param token - The Cloudflare API token.
 * @param accountId - The Cloudflare account id to scope the listings to.
 * @param kinds - The resource kinds present in the manifest (the only kinds queried).
 * @param r2Jurisdictions - The R2 jurisdictions to list; `undefined` is the default listing (no
 *   extra header). Defaults to the default listing only.
 * @returns The existing resources, indexed by kind (un-queried kinds resolve empty).
 * @throws {Error} When any listing request fails.
 * @example
 * ```ts
 * const existing = await listExisting(token, accountId, new Set(["kv", "d1"]));
 * if (existing.kv.has("SESSIONS")) { ... }
 * ```
 */
export const listExisting = async (
  token: string,
  accountId: string,
  kinds: ReadonlySet<ListableKind>,
  r2Jurisdictions: ReadonlyArray<Jurisdiction | undefined> = [undefined]
): Promise<ExistingResources> => {
  const base = `/accounts/${accountId}`;
  const [kv, d1, r2, queues] = await Promise.all([
    kinds.has("kv")
      ? cfGet<Array<{ id: string; title: string }>>(token, `${base}/storage/kv/namespaces`)
      : Promise.resolve<Array<{ id: string; title: string }>>([]),
    kinds.has("d1")
      ? cfGet<D1ListItem[]>(token, `${base}/d1/database`)
      : Promise.resolve<D1ListItem[]>([]),
    kinds.has("r2")
      ? listR2Buckets(token, base, r2Jurisdictions)
      : Promise.resolve(new Set<string>()),
    kinds.has("queue")
      ? cfGet<Array<{ queue_name: string }>>(token, `${base}/queues`)
      : Promise.resolve<Array<{ queue_name: string }>>([])
  ]);

  const d1Jurisdiction = new Map<string, string>();
  for (const database of d1) {
    if (typeof database.jurisdiction === "string" && database.jurisdiction !== "") {
      d1Jurisdiction.set(database.name, database.jurisdiction);
    }
  }

  return {
    kv: new Map(kv.map(namespace => [namespace.title, namespace.id])),
    d1: new Map(d1.map(database => [database.name, database.uuid])),
    d1Jurisdiction,
    r2,
    queue: new Set(queues.map(queue => queue.queue_name))
  };
};
