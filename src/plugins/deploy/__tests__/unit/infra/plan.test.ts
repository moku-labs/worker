/**
 * Unit tests for the infra preflight planner (Cloudflare client mocked).
 */
/* eslint-disable unicorn/no-null -- TurnExisting.workerSecrets is `null` by contract when the
   script does not exist yet; the mocks must produce exactly that shape. */
import { describe, expect, it, vi } from "vitest";

import type { Ctx, ExternalManifest } from "../../../types";

vi.mock("../../../infra/cloudflare", () => ({
  listExisting: vi.fn(),
  resolveAccount: vi.fn().mockResolvedValue({ id: "acc-123", name: "Play Co" })
}));

// The turn preflight is REST-bound; mock the fetch, keep the pure `turnExists` rule real.
vi.mock("../../../providers/turn", async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    fetchTurnExisting: vi.fn().mockResolvedValue({
      workerSecrets: null,
      keysByName: new Map<string, string>(),
      keysListable: false
    })
  };
});

import { listExisting } from "../../../infra/cloudflare";
import { planInfra } from "../../../infra/plan";
import { fetchTurnExisting } from "../../../providers/turn";

/** An empty existing-resources index. */
const emptyExisting = () => ({
  kv: new Map<string, string>(),
  d1: new Map<string, string>(),
  d1Jurisdiction: new Map<string, string>(),
  r2: new Set<string>(),
  queue: new Set<string>()
});

/** Build a mock deploy ctx with just the env + emit surface planInfra uses. */
const makeCtx = (accountId?: string): Ctx =>
  ({
    emit: vi.fn(),
    env: {
      get: (key: string) => (key === "CLOUDFLARE_ACCOUNT_ID" ? accountId : undefined),
      require: () => "test-token",
      has: () => true,
      getPublic: () => ({}),
      getPublicMap: () => new Map<string, string>()
    }
  }) as unknown as Ctx;

const manifest = (resources: ExternalManifest["resources"]): ExternalManifest => ({
  name: "w",
  compatibilityDate: "2026-06-17",
  resources
});

describe("planInfra", () => {
  it("classifies a missing kv resource as missing", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());

    const plan = await planInfra(
      makeCtx("acc-123"),
      manifest([{ kind: "kv", name: "tracker-sessions", binding: "SESSIONS" }])
    );

    expect(plan.missing).toEqual([{ kind: "kv", name: "tracker-sessions", binding: "SESSIONS" }]);
    expect(plan.exists).toEqual([]);
  });

  it("classifies an existing kv resource (matched by name) as existing and captures its id", async () => {
    const existing = emptyExisting();
    existing.kv.set("tracker-sessions", "ns-123");
    vi.mocked(listExisting).mockResolvedValue(existing);

    const plan = await planInfra(
      makeCtx("acc-123"),
      manifest([{ kind: "kv", name: "tracker-sessions", binding: "SESSIONS" }])
    );

    expect(plan.exists).toEqual([
      { resource: { kind: "kv", name: "tracker-sessions", binding: "SESSIONS" }, id: "ns-123" }
    ]);
    expect(plan.missing).toEqual([]);
  });

  it("partitions durable objects into `ships` — never exists/missing (they ship with the Worker)", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());

    const plan = await planInfra(
      makeCtx("acc-123"),
      manifest([{ kind: "do", binding: "COUNTER", className: "Counter" }])
    );

    // The DO is never "to create" (it deploys with the Worker) and never "exists" (the planner never
    // queried the account for it) — it gets its own `ships` bucket.
    expect(plan.missing).toEqual([]);
    expect(plan.exists).toEqual([]);
    expect(plan.ships).toEqual([{ kind: "do", binding: "COUNTER", className: "Counter" }]);
  });

  it("treats a queue as existing only when its name already exists", async () => {
    const existing = emptyExisting();
    vi.mocked(listExisting).mockResolvedValue(existing);

    const partial = await planInfra(
      makeCtx("acc-123"),
      manifest([{ kind: "queue", name: "orders", binding: "ORDERS" }])
    );
    expect(partial.missing).toHaveLength(1);

    existing.queue.add("orders");
    const full = await planInfra(
      makeCtx("acc-123"),
      manifest([{ kind: "queue", name: "orders", binding: "ORDERS" }])
    );
    expect(full.exists).toHaveLength(1);
  });

  it("emits provision:plan with the counts (incl. ships) and account", async () => {
    const existing = emptyExisting();
    existing.kv.set("cache-a", "id-a");
    vi.mocked(listExisting).mockResolvedValue(existing);
    const ctx = makeCtx("acc-123");

    await planInfra(
      ctx,
      manifest([
        { kind: "kv", name: "cache-a", binding: "A" },
        { kind: "kv", name: "cache-b", binding: "B" },
        { kind: "do", binding: "COUNTER", className: "Counter" }
      ])
    );

    expect(ctx.emit).toHaveBeenCalledWith("provision:plan", {
      exists: 1,
      missing: 1,
      ships: 1,
      account: "acc-123"
    });
  });

  it("resolves the account when CLOUDFLARE_ACCOUNT_ID is not pinned", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());

    const plan = await planInfra(makeCtx(), manifest([]));

    expect(plan).toMatchObject({ account: "Play Co", accountId: "acc-123" });
  });

  it("lists only the kinds the manifest declares (DO excluded — it ships with the script)", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());

    await planInfra(
      makeCtx("acc-123"),
      manifest([
        { kind: "kv", name: "tracker-sessions", binding: "SESSIONS" },
        { kind: "d1", name: "tracker-db", binding: "DB" },
        { kind: "do", binding: "COUNTER", className: "Counter" }
      ])
    );

    expect(listExisting).toHaveBeenCalledWith("test-token", "acc-123", new Set(["kv", "d1"]));
  });

  describe("jurisdiction", () => {
    const euBucket = {
      kind: "r2",
      name: "kitto-analytics",
      binding: "ANALYTICS_R2",
      jurisdiction: "eu"
    } as const;
    const euDatabase = {
      kind: "d1",
      name: "kitto-db",
      binding: "DB",
      jurisdiction: "eu"
    } as const;
    const MISMATCH_ERROR =
      '[worker] D1 database "kitto-db" exists in jurisdiction "default" but the config asks for "eu".\n' +
      "  A D1 jurisdiction is set at creation and cannot be changed: use another name, or delete the database and deploy again.";

    it("an EU-declared bucket present in the EU listing exists", async () => {
      const existing = emptyExisting();
      existing.r2.add("eu:kitto-analytics");
      vi.mocked(listExisting).mockResolvedValue(existing);

      const plan = await planInfra(makeCtx("acc-123"), manifest([euBucket]));

      expect(plan.exists).toEqual([{ resource: euBucket }]);
      expect(plan.missing).toEqual([]);
    });

    it("an EU-declared bucket whose name exists only in the default listing is missing", async () => {
      const existing = emptyExisting();
      existing.r2.add("kitto-analytics");
      vi.mocked(listExisting).mockResolvedValue(existing);

      const plan = await planInfra(makeCtx("acc-123"), manifest([euBucket]));

      // Bug caught: the same-name default bucket is adopted, and the app binds the wrong bucket.
      expect(plan.missing).toEqual([euBucket]);
      expect(plan.exists).toEqual([]);
    });

    it("lists R2 with the declared jurisdiction as the fourth argument", async () => {
      vi.mocked(listExisting).mockResolvedValue(emptyExisting());

      await planInfra(makeCtx("acc-123"), manifest([euBucket]));

      expect(listExisting).toHaveBeenCalledWith("test-token", "acc-123", new Set(["r2"]), ["eu"]);
    });

    it("lists the default listing too when another r2 bucket declares no jurisdiction", async () => {
      vi.mocked(listExisting).mockResolvedValue(emptyExisting());

      await planInfra(
        makeCtx("acc-123"),
        manifest([euBucket, { kind: "r2", name: "kitto-plain", binding: "PLAIN" }])
      );

      // Bug caught: the plain bucket is looked for in a listing that was never fetched → re-created.
      const fourth = vi.mocked(listExisting).mock.calls.at(-1)?.[3];
      expect(fourth).toHaveLength(2);
      expect(fourth).toEqual(expect.arrayContaining(["eu", undefined]));
    });

    it("calls listExisting with exactly three arguments when no r2 bucket declares a jurisdiction", async () => {
      vi.mocked(listExisting).mockResolvedValue(emptyExisting());

      await planInfra(
        makeCtx("acc-123"),
        manifest([{ kind: "r2", name: "kitto-plain", binding: "PLAIN" }])
      );

      // Bug caught: an extra `[undefined]` argument changes the call shape for apps that set none.
      expect(vi.mocked(listExisting).mock.calls.at(-1)).toEqual([
        "test-token",
        "acc-123",
        new Set(["r2"])
      ]);
    });

    it("an EU-declared d1 whose listing reports eu exists, with its id", async () => {
      const existing = emptyExisting();
      existing.d1.set("kitto-db", "uuid-1");
      existing.d1Jurisdiction.set("kitto-db", "eu");
      vi.mocked(listExisting).mockResolvedValue(existing);

      const plan = await planInfra(makeCtx("acc-123"), manifest([euDatabase]));

      expect(plan.exists).toEqual([{ resource: euDatabase, id: "uuid-1" }]);
    });

    it("an EU-declared d1 whose listing reports no jurisdiction stops the preflight with the two-line error", async () => {
      const existing = emptyExisting();
      existing.d1.set("kitto-db", "uuid-1");
      vi.mocked(listExisting).mockResolvedValue(existing);

      // Bug caught: the deploy adopts a default-jurisdiction database as if it were the EU one.
      const failure = await planInfra(makeCtx("acc-123"), manifest([euDatabase])).catch(
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toBe(MISMATCH_ERROR);
    });

    it("names the reported jurisdiction in the mismatch error when the database is in another one", async () => {
      const existing = emptyExisting();
      existing.d1.set("kitto-db", "uuid-1");
      existing.d1Jurisdiction.set("kitto-db", "fedramp");
      vi.mocked(listExisting).mockResolvedValue(existing);

      await expect(planInfra(makeCtx("acc-123"), manifest([euDatabase]))).rejects.toThrow(
        'exists in jurisdiction "fedramp" but the config asks for "eu".'
      );
    });

    it("the same mismatch with strictJurisdiction: false does not throw and the database exists", async () => {
      const existing = emptyExisting();
      existing.d1.set("kitto-db", "uuid-1");
      vi.mocked(listExisting).mockResolvedValue(existing);

      const plan = await planInfra(makeCtx("acc-123"), manifest([euDatabase]), {
        strictJurisdiction: false
      });

      // Bug caught: a stage whose database is in the wrong jurisdiction cannot be torn down.
      expect(plan.exists).toEqual([{ resource: euDatabase, id: "uuid-1" }]);
    });

    it("a d1 with no declared jurisdiction is adopted whatever the listing reports", async () => {
      const existing = emptyExisting();
      existing.d1.set("kitto-db", "uuid-1");
      existing.d1Jurisdiction.set("kitto-db", "eu");
      vi.mocked(listExisting).mockResolvedValue(existing);
      const plain = { kind: "d1", name: "kitto-db", binding: "DB" } as const;

      const plan = await planInfra(makeCtx("acc-123"), manifest([plain]));

      // Bug caught: apps that never set a jurisdiction start failing their preflight.
      expect(plan.exists).toEqual([{ resource: plain, id: "uuid-1" }]);
    });

    it("an EU-declared d1 that does not exist yet is missing, not an error", async () => {
      vi.mocked(listExisting).mockResolvedValue(emptyExisting());

      const plan = await planInfra(makeCtx("acc-123"), manifest([euDatabase]));

      expect(plan.missing).toEqual([euDatabase]);
    });
  });

  it("judges a turn resource by the WORKER'S BOUND SECRETS — both bound → exists (id captured when a same-name key is found)", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());
    vi.mocked(fetchTurnExisting).mockResolvedValueOnce({
      workerSecrets: new Set(["TURN_KEY_ID", "TURN_KEY_API_TOKEN"]),
      keysByName: new Map([["app-turn", "uid-9"]]),
      keysListable: true,
      mintOk: null
    });

    const plan = await planInfra(
      makeCtx("acc-123"),
      manifest([
        {
          kind: "turn",
          name: "app-turn",
          keyIdBinding: "TURN_KEY_ID",
          apiTokenBinding: "TURN_KEY_API_TOKEN",
          verifyPath: false
        }
      ])
    );

    expect(plan.exists).toEqual([
      {
        resource: {
          kind: "turn",
          name: "app-turn",
          keyIdBinding: "TURN_KEY_ID",
          apiTokenBinding: "TURN_KEY_API_TOKEN",
          verifyPath: false
        },
        id: "uid-9"
      }
    ]);
    expect(plan.missing).toEqual([]);
  });

  it("a turn resource with unbound secrets is MISSING — even when a same-name key exists (its secret is unrecoverable)", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());
    vi.mocked(fetchTurnExisting).mockResolvedValueOnce({
      workerSecrets: new Set(["TURN_KEY_ID"]), // half-bound (torn run)
      keysByName: new Map([["app-turn", "uid-9"]]),
      keysListable: true,
      mintOk: null
    });

    const plan = await planInfra(
      makeCtx("acc-123"),
      manifest([
        {
          kind: "turn",
          name: "app-turn",
          keyIdBinding: "TURN_KEY_ID",
          apiTokenBinding: "TURN_KEY_API_TOKEN",
          verifyPath: false
        }
      ])
    );

    expect(plan.missing).toHaveLength(1);
    expect(plan.exists).toEqual([]);
    // The plan carries the turn preflight so the provision step can delete the stale key.
    expect(plan.turn?.keysByName.get("app-turn")).toBe("uid-9");
  });

  it("turn never rides the account LISTING (no Calls scope needed to plan) and skips the fetch when none is declared", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());

    await planInfra(
      makeCtx("acc-123"),
      manifest([
        { kind: "kv", name: "cache", binding: "KV" },
        {
          kind: "turn",
          name: "app-turn",
          keyIdBinding: "TURN_KEY_ID",
          apiTokenBinding: "TURN_KEY_API_TOKEN",
          verifyPath: false
        }
      ])
    );
    expect(listExisting).toHaveBeenCalledWith("test-token", "acc-123", new Set(["kv"]));
    expect(fetchTurnExisting).toHaveBeenCalledWith(
      { accountId: "acc-123", token: "test-token" },
      "w",
      false, // the fixture disables functional verification
      undefined // no env-key pair in the test env
    );

    vi.mocked(fetchTurnExisting).mockClear();
    await planInfra(makeCtx("acc-123"), manifest([{ kind: "kv", name: "cache", binding: "KV" }]));
    expect(fetchTurnExisting).not.toHaveBeenCalled();
  });

  it("reads the escape-hatch pair from the deploy env (binding names) and threads it to the preflight", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());
    const ctx = makeCtx("acc-123");
    // The mock env answers the binding names — the .env.local escape hatch.
    const envValues: Record<string, string> = {
      TURN_KEY_ID: "env-uid",
      TURN_KEY_API_TOKEN: "env-secret"
    };
    (ctx as { env: unknown }).env = {
      get: (key: string) => envValues[key],
      require: () => "test-token",
      has: () => true,
      getPublic: () => ({}),
      getPublicMap: () => new Map<string, string>()
    };

    await planInfra(
      ctx,
      manifest([
        {
          kind: "turn",
          name: "app-turn",
          keyIdBinding: "TURN_KEY_ID",
          apiTokenBinding: "TURN_KEY_API_TOKEN",
          verifyPath: false
        }
      ])
    );

    expect(fetchTurnExisting).toHaveBeenCalledWith(
      { accountId: "acc-123", token: "test-token" },
      "w",
      false,
      { keyId: "env-uid", apiToken: "env-secret" }
    );
  });

  it("annotates an env-key turn exists row distinctly", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());
    vi.mocked(fetchTurnExisting).mockResolvedValueOnce({
      workerSecrets: new Set(["TURN_KEY_ID", "TURN_KEY_API_TOKEN"]),
      keysByName: new Map(),
      keysListable: false,
      mintOk: true,
      envKey: { keyId: "env-uid", apiToken: "env-secret", mintOk: true }
    });

    const plan = await planInfra(
      makeCtx("acc-123"),
      manifest([
        {
          kind: "turn",
          name: "app-turn",
          keyIdBinding: "TURN_KEY_ID",
          apiTokenBinding: "TURN_KEY_API_TOKEN",
          verifyPath: false
        }
      ])
    );

    expect(plan.exists[0]?.note).toBe("env key (.env.local) — mint verified live");
  });

  it("annotates a FALLBACK-judged turn exists (listing unavailable) so the plan never over-claims", async () => {
    vi.mocked(listExisting).mockResolvedValue(emptyExisting());
    vi.mocked(fetchTurnExisting).mockResolvedValueOnce({
      workerSecrets: new Set(["TURN_KEY_ID", "TURN_KEY_API_TOKEN"]),
      keysByName: new Map(), // 403'd listing → nothing known about key names
      keysListable: false,
      mintOk: null
    });

    const plan = await planInfra(
      makeCtx("acc-123"),
      manifest([
        {
          kind: "turn",
          name: "app-turn",
          keyIdBinding: "TURN_KEY_ID",
          apiTokenBinding: "TURN_KEY_API_TOKEN",
          verifyPath: false
        }
      ])
    );

    expect(plan.exists).toHaveLength(1);
    expect(plan.exists[0]?.note).toBe("secrets bound — unverified: token lacks Calls read");
    // The strict (verified) path carries NO note — asserted by the name-anchored exists test above.
  });
});
