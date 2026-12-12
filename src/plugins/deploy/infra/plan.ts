/**
 * @file deploy plugin — infra preflight planner.
 *
 * Reads the `.env` Cloudflare token, lists what already exists in the account, and diffs it
 * against the assembled manifest to produce an InfraPlan (existing vs missing vs ships-with-Worker
 * for Durable Objects). Read-only: emits `provision:plan` and writes nothing. Node-only; never
 * imported by the runtime Worker bundle.
 */
import { fetchTurnExisting, turnExists } from "../providers/turn";
import type {
  Ctx,
  ExternalManifest,
  InfraPlan,
  Jurisdiction,
  ProvisionedRef,
  ResourceManifest
} from "../types";
import type { ExistingResources, ListableKind } from "./cloudflare";
import { listExisting, resolveAccount } from "./cloudflare";
import { r2Key } from "./keys";

/**
 * An account-LISTABLE resource — every kind except a Durable Object (ships with the Worker) and a
 * TURN key (judged by the worker's bound secrets via its own preflight — `turnExists` — because the
 * key secret is unrecoverable after creation, so the account key listing alone cannot tell a usable
 * key from a torn one).
 */
type ProvisionableManifest = Exclude<ResourceManifest, { kind: "do" | "turn" }>;

/**
 * Decide whether a single API-provisioned resource already exists in the account, recovering its id
 * (kv/d1) when it does. Durable Objects are NOT handled here — they ship with the Worker (`wrangler
 * deploy` + the auto-derived DO migration create the namespace), are never provisioned via the API,
 * and are partitioned into the plan's `ships` bucket by {@link planInfra} before this is ever called.
 *
 * @param resource - The declared (provisionable) resource descriptor.
 * @param existing - The indexed set of resources already in the account.
 * @returns Whether it exists, plus the captured id for kv/d1.
 * @example
 * ```ts
 * checkExisting({ kind: "kv", binding: "SESSIONS" }, existing); // { exists: true, id: "ns123" }
 * ```
 */
const checkExisting = (
  resource: ProvisionableManifest,
  existing: ExistingResources
): { exists: boolean; id?: string } => {
  switch (resource.kind) {
    case "kv": {
      const id = existing.kv.get(resource.name);
      return id === undefined ? { exists: false } : { exists: true, id };
    }
    case "d1": {
      const id = existing.d1.get(resource.name);
      return id === undefined ? { exists: false } : { exists: true, id };
    }
    case "r2": {
      return { exists: existing.r2.has(r2Key(resource.name, resource.jurisdiction)) };
    }
    case "queue": {
      return { exists: existing.queue.has(resource.name) };
    }
  }
};

/**
 * Partition the declared resources into the plan's three buckets: Durable Objects ship with the
 * Worker; a TURN key exists when BOTH its secrets are bound on the worker (`turnExists` — the id is
 * captured when a same-name account key is found, for teardown); everything else is judged against
 * the account listing (`checkExisting`, ids captured for kv/d1).
 *
 * @param resources - The manifest's declared resources.
 * @param existing - The account listing for the listable kinds.
 * @param turn - The TURN preflight state.
 * @param turn.workerSecrets - Secret names bound on the worker; `null` when the script is missing.
 * @param turn.keysByName - Account TURN keys by name → uid (best-effort).
 * @param turn.keysListable - Whether the key listing succeeded (false → functional fallback).
 * @param turn.mintOk - Live mint check of the deployed endpoint (false = dead key → missing).
 * @param turn.envKey - The .env.local escape-hatch pair, when set (mint-validated).
 * @param turn.envKey.keyId - The env pair's key id.
 * @param turn.envKey.apiToken - The env pair's key API token.
 * @param turn.envKey.mintOk - The pair's own mint validation result.
 * @returns The exists/missing/ships buckets.
 * @example
 * ```ts
 * const { exists, missing, ships } = partitionResources(manifest.resources, existing, turn);
 * ```
 */
const partitionResources = (
  resources: ResourceManifest[],
  existing: ExistingResources,
  turn: {
    workerSecrets: Set<string> | null;
    keysByName: Map<string, string>;
    keysListable: boolean;
    mintOk: boolean | null;
    envKey?: { keyId: string; apiToken: string; mintOk: boolean | null };
  }
): { exists: ProvisionedRef[]; missing: ResourceManifest[]; ships: ResourceManifest[] } => {
  const exists: ProvisionedRef[] = [];
  const missing: ResourceManifest[] = [];
  const ships: ResourceManifest[] = [];

  /**
   * Existing-ref classifier per kind: an exists-ref (id captured when known), or undefined (missing).
   *
   * @param resource - The declared (non-DO) resource.
   * @returns The exists-ref, or undefined when the resource must be created.
   * @example
   * ```ts
   * const ref = existingRef({ kind: "kv", name: "cache", binding: "KV" });
   * ```
   */
  const existingRef = (
    resource: Exclude<ResourceManifest, { kind: "do" }>
  ): ProvisionedRef | undefined => {
    if (resource.kind === "turn") {
      if (!turnExists(resource, turn)) return undefined;
      const id = turn.keysByName.get(resource.name);
      // Say exactly what was verified — never a bare "(exists)" for something nobody checked.
      if (turn.envKey !== undefined) {
        return { resource, note: "env key (.env.local) — mint verified live" };
      }
      if (!turn.keysListable) {
        const note =
          turn.mintOk === true
            ? "mint verified live — key name unverified: token lacks Calls read"
            : "secrets bound — unverified: token lacks Calls read";
        return { resource, note };
      }
      return id === undefined ? { resource } : { resource, id };
    }
    const check = checkExisting(resource, existing);
    if (!check.exists) return undefined;
    return check.id === undefined ? { resource } : { resource, id: check.id };
  };

  for (const resource of resources) {
    if (resource.kind === "do") {
      ships.push(resource);
      continue;
    }
    const ref = existingRef(resource);
    if (ref === undefined) {
      missing.push(resource);
    } else {
      exists.push(ref);
    }
  }

  return { exists, missing, ships };
};

/**
 * The distinct R2 jurisdictions the manifest's buckets declare (`undefined` for a bucket without
 * one), in first-seen order — or `undefined` when NO bucket declares a jurisdiction, so the caller
 * keeps the plain three-argument `listExisting` call of an app that sets none.
 *
 * @param resources - The manifest's declared resources.
 * @returns The jurisdictions to list, or `undefined` when none is declared.
 * @example
 * ```ts
 * r2Jurisdictions([{ kind: "r2", name: "a", binding: "A", jurisdiction: "eu" }]); // ["eu"]
 * ```
 */
const r2Jurisdictions = (
  resources: ResourceManifest[]
): Array<Jurisdiction | undefined> | undefined => {
  const buckets = resources.filter(
    (resource): resource is Extract<ResourceManifest, { kind: "r2" }> => resource.kind === "r2"
  );
  if (!buckets.some(bucket => bucket.jurisdiction !== undefined)) return undefined;
  return [...new Set(buckets.map(bucket => bucket.jurisdiction))];
};

/**
 * Stop the preflight when a declared D1 jurisdiction disagrees with the existing database of the same
 * name: a D1 jurisdiction is set at creation and cannot be changed, so adopting it would silently
 * leave the data outside the declared jurisdiction. A d1 resource that declares none is adopted as
 * before, whatever the database reports.
 *
 * @param resources - The manifest's declared resources.
 * @param existing - The account listing (names → ids, names → reported jurisdictions).
 * @throws {Error} When an existing database reports a jurisdiction other than the declared one.
 * @example
 * ```ts
 * const resources = [{ kind: "d1", name: "db-dev", binding: "DB", jurisdiction: "eu" }];
 * const existing = { d1: new Map([["db-dev", "uuid-1"]]), d1Jurisdiction: new Map() }; // reports none
 * assertD1Jurisdictions(resources, existing);
 * // throws: [worker] D1 database "db-dev" exists in jurisdiction "default" but the config asks for "eu".
 * //   A D1 jurisdiction is set at creation and cannot be changed: use another name, or delete the database and deploy again.
 * ```
 */
const assertD1Jurisdictions = (
  resources: ResourceManifest[],
  existing: ExistingResources
): void => {
  for (const resource of resources) {
    if (resource.kind !== "d1" || resource.jurisdiction === undefined) continue;
    if (!existing.d1.has(resource.name)) continue;

    const actual = existing.d1Jurisdiction.get(resource.name);
    if (actual !== resource.jurisdiction) {
      throw new Error(
        `[worker] D1 database "${resource.name}" exists in jurisdiction "${actual ?? "default"}" but the config asks for "${resource.jurisdiction}".\n` +
          "  A D1 jurisdiction is set at creation and cannot be changed: use another name, or delete the database and deploy again."
      );
    }
  }
};

/**
 * Run the read-only infra preflight: resolve the account, list existing resources, diff against
 * the manifest, emit `provision:plan`, and return the plan. Writes nothing.
 *
 * @param ctx - The deploy plugin context (env + emit).
 * @param manifest - The assembled (or caller-supplied) deploy manifest.
 * @param opts - Optional preflight options.
 * @param opts.strictJurisdiction - Throw when a declared D1 jurisdiction disagrees with the existing
 *   database of that name. Default `true`; teardown passes `false` because it deletes by name and a
 *   mismatched database must stay destroyable.
 * @returns The infra plan: existing (with ids) vs missing vs ships-with-Worker (Durable Objects).
 * @throws {Error} When the token is absent/invalid, a Cloudflare listing fails, or (strict) a D1
 *   database exists in another jurisdiction than the declared one.
 * @example
 * ```ts
 * const plan = await planInfra(ctx, manifest);
 * ```
 */
export const planInfra = async (
  ctx: Ctx,
  manifest: ExternalManifest,
  opts?: { strictJurisdiction?: boolean }
): Promise<InfraPlan> => {
  const token = ctx.env.require("CLOUDFLARE_API_TOKEN");

  // Use a pinned account id when the consumer provided one; else resolve the first accessible.
  const pinnedAccountId = ctx.env.get("CLOUDFLARE_ACCOUNT_ID");
  const account = pinnedAccountId
    ? { id: pinnedAccountId, name: pinnedAccountId }
    : await resolveAccount(token);

  // Query only the kinds the app declares (DO is never listed — it ships with the script; TURN has
  // its own preflight below), so the token needs read permission on just those kinds.
  const kinds = new Set<ListableKind>();
  for (const resource of manifest.resources) {
    if (resource.kind !== "do" && resource.kind !== "turn") kinds.add(resource.kind);
  }
  // R2 is listed per declared jurisdiction; with none declared the call keeps its three-argument shape.
  const jurisdictions = r2Jurisdictions(manifest.resources);
  const existing =
    jurisdictions === undefined
      ? await listExisting(token, account.id, kinds)
      : await listExisting(token, account.id, kinds, jurisdictions);

  if (opts?.strictJurisdiction ?? true) {
    assertD1Jurisdictions(manifest.resources, existing);
  }

  // TURN preflight — one fail-open read when any turn resource is declared: the worker's bound
  // secret names (the EXISTS truth — a hand-bound key counts, a secretless same-name key does not)
  // plus the account's keys by name (best-effort; feeds stale cleanup + teardown ids only, so the
  // token needs no Calls scope just to plan).
  const turnResources = manifest.resources.filter(
    (resource): resource is Extract<ResourceManifest, { kind: "turn" }> => resource.kind === "turn"
  );
  // Escape hatch: a TURN key pair in the deploy env (.env.local — the resource's binding names)
  // becomes the provisioning SOURCE, validated by its own mint; no Cloudflare account API needed.
  const first = turnResources[0];
  const envKeyId = first ? ctx.env?.get(first.keyIdBinding) : undefined;
  const envApiToken = first ? ctx.env?.get(first.apiTokenBinding) : undefined;
  const envPair =
    envKeyId !== undefined && envKeyId !== "" && envApiToken !== undefined && envApiToken !== ""
      ? { keyId: envKeyId, apiToken: envApiToken }
      : undefined;

  const turn =
    turnResources.length > 0
      ? await fetchTurnExisting(
          { accountId: account.id, token },
          manifest.name,
          // One functional check per script — the first declared resource's path (the usual case
          // is exactly one turn resource).
          first?.verifyPath ?? false,
          envPair
        )
      : /* eslint-disable unicorn/no-null -- TurnExisting fields are null-when-missing by contract */
        {
          workerSecrets: null,
          keysByName: new Map<string, string>(),
          keysListable: false,
          mintOk: null
        };
  /* eslint-enable unicorn/no-null */

  // Partition the declared resources: DOs ship with the Worker; TURN judges against the worker's
  // bound secrets; the rest are already-existing vs still-missing per the account listing.
  const { exists, missing, ships } = partitionResources(manifest.resources, existing, turn);

  ctx.emit("provision:plan", {
    exists: exists.length,
    missing: missing.length,
    ships: ships.length,
    account: account.name
  });

  return {
    account: account.name,
    accountId: account.id,
    exists,
    missing,
    ships,
    ...(turnResources.length > 0 ? { turn } : {})
  };
};
