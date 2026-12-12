/**
 * Integration test: an R2 jurisdiction travels from the storage instance through the REAL deploy
 * pipeline — preflight listing, bucket creation and the generated wrangler config.
 *
 * Unlike `deploy.test.ts` (which mocks the providers, `wrangler-config` and `infra/plan` wholesale),
 * only the outer edges are stubbed here: the wrangler runner, global `fetch` (the Cloudflare REST
 * API) and the filesystem writes. The real framework `createApp`, storage plugin, providers,
 * `infra/plan`, `infra/cloudflare`, auth verification and `wrangler-config` all run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../../../../index";
import { d1Plugin } from "../../../d1";
import { durableObjectsPlugin } from "../../../durable-objects";
import { kvPlugin } from "../../../kv";
import { queuesPlugin } from "../../../queues";
import { storagePlugin } from "../../../storage";
import { deployPlugin } from "../../index";

// ─────────────────────────────────────────────────────────────────────────────
// Outer-edge stubs — hoisted by vitest
// ─────────────────────────────────────────────────────────────────────────────

vi.mock("../../runner", () => ({
  runWrangler: vi.fn(),
  runWranglerYes: vi.fn(),
  runWranglerInherit: vi.fn()
}));

vi.mock("node:fs/promises", async importOriginal => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  writeFile: vi.fn().mockResolvedValue(undefined)
}));

// No wrangler config exists yet, so the writer starts from scratch; every other path is real.
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn((target: string) =>
      String(target) === "wrangler.jsonc" ? false : actual.existsSync(target)
    )
  };
});

import { writeFile } from "node:fs/promises";
import { runWrangler, runWranglerYes } from "../../runner";

// ─────────────────────────────────────────────────────────────────────────────
// Harness
// ─────────────────────────────────────────────────────────────────────────────

/** The stage-qualified bucket name: base "kitto-analytics" + stage "test". */
const BUCKET = "kitto-analytics-test";

/** A Cloudflare REST success envelope as a fetch Response. */
const cloudflareResponse = (result: unknown): Promise<Response> =>
  Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve({ success: true, result })
  } as Response);

/**
 * Stub global fetch as a tiny Cloudflare: token verify answers active; the R2 list answers `euBuckets`
 * for a request carrying `cf-r2-jurisdiction: eu` and an empty default listing otherwise.
 *
 * @param euBuckets - The buckets the EU listing returns.
 * @returns The fetch mock, for request assertions.
 */
const stubCloudflare = (euBuckets: Array<{ name: string; jurisdiction?: string }>) => {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith("/user/tokens/verify")) {
      return cloudflareResponse({ id: "token-1", status: "active" });
    }
    if (url.endsWith("/accounts/acc-1/r2/buckets")) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const buckets = headers["cf-r2-jurisdiction"] === "eu" ? euBuckets : [];
      return cloudflareResponse({ buckets });
    }
    throw new Error(`unexpected Cloudflare request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

/** Build the real app with one EU storage instance, then run a CI deploy. */
const deployEuApp = async (): Promise<void> => {
  const app = createApp({
    config: { stage: "test", name: "kitto", compatibilityDate: "2026-06-17" },
    plugins: [storagePlugin, kvPlugin, d1Plugin, queuesPlugin, durableObjectsPlugin, deployPlugin],
    pluginConfigs: {
      storage: {
        analytics: { name: "kitto-analytics", binding: "ANALYTICS_R2", jurisdiction: "eu" }
      }
    }
  });
  const report = await app.deploy.run({ ci: true });
  expect(report.status).toBe("deployed");
};

/** The JSON object the generated wrangler config was written as. */
const writtenConfig = (): Record<string, unknown> => {
  const call = vi.mocked(writeFile).mock.calls.find(([file]) => file === "wrangler.jsonc");
  return JSON.parse(String(call?.[1])) as Record<string, unknown>;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "test-token");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acc-1");
  vi.mocked(runWrangler).mockImplementation(args =>
    Promise.resolve(args[0] === "deploy" ? "https://kitto-test.workers.dev" : "")
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ─────────────────────────────────────────────────────────────────────────────
// Scenarios
// ─────────────────────────────────────────────────────────────────────────────

describe("R2 jurisdiction through the real deploy pipeline", () => {
  it("lists the EU, creates the missing EU bucket with --jurisdiction eu and binds it with its jurisdiction", async () => {
    const fetchMock = stubCloudflare([]);

    await deployEuApp();

    // The preflight read the EU listing (and only it: no bucket is declared outside the EU).
    const r2Lists = fetchMock.mock.calls.filter(([url]) => url.endsWith("/r2/buckets"));
    expect(r2Lists).toHaveLength(1);
    expect(r2Lists[0]?.[1]?.headers).toMatchObject({ "cf-r2-jurisdiction": "eu" });

    // The missing bucket was created in the EU, under its stage-qualified name.
    expect(runWrangler).toHaveBeenCalledWith([
      "r2",
      "bucket",
      "create",
      BUCKET,
      "--jurisdiction",
      "eu"
    ]);

    // The generated binding carries the jurisdiction.
    expect(writtenConfig().r2_buckets).toEqual([
      { binding: "ANALYTICS_R2", bucket_name: BUCKET, jurisdiction: "eu" }
    ]);
  });

  it("adopts a bucket the EU listing already holds: no create call, same binding written", async () => {
    stubCloudflare([{ name: BUCKET, jurisdiction: "eu" }]);

    await deployEuApp();

    const createdAnything = vi.mocked(runWrangler).mock.calls.some(([args]) => args[0] === "r2");
    expect(createdAnything).toBe(false);
    expect(writtenConfig().r2_buckets).toEqual([
      { binding: "ANALYTICS_R2", bucket_name: BUCKET, jurisdiction: "eu" }
    ]);
  });
});

describe("D1 jurisdiction mismatch through the real deploy pipeline", () => {
  /** The stage-qualified database name: base "kitto-db" + stage "test". */
  const DATABASE = "kitto-db-test";

  it("stops the deploy before any create or wrangler deploy when the API reports null for an EU-declared database", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.endsWith("/user/tokens/verify")) {
          return cloudflareResponse({ id: "token-1", status: "active" });
        }
        if (url.endsWith("/accounts/acc-1/d1/database")) {
          // eslint-disable-next-line unicorn/no-null -- the Cloudflare list reports `null` for a default database
          return cloudflareResponse([{ uuid: "db-uuid", name: DATABASE, jurisdiction: null }]);
        }
        throw new Error(`unexpected Cloudflare request: ${url}`);
      })
    );
    const app = createApp({
      config: { stage: "test", name: "kitto", compatibilityDate: "2026-06-17" },
      plugins: [
        storagePlugin,
        kvPlugin,
        d1Plugin,
        queuesPlugin,
        durableObjectsPlugin,
        deployPlugin
      ],
      pluginConfigs: {
        d1: { main: { name: "kitto-db", binding: "DB", jurisdiction: "eu" } }
      }
    });

    // Bug caught: a null reported by the API is read as a match and an EU-declared app silently
    // adopts a non-EU database.
    await expect(app.deploy.run({ ci: true })).rejects.toMatchObject({
      message:
        `[worker] D1 database "${DATABASE}" exists in jurisdiction "default" but the config asks for "eu".\n` +
        "  A D1 jurisdiction is set at creation and cannot be changed: use another name, or delete the database and deploy again."
    });

    const commands = [
      ...vi.mocked(runWrangler).mock.calls.map(([args]) => args),
      ...vi.mocked(runWranglerYes).mock.calls.map(([args]) => args)
    ];
    expect(commands.some(args => args[0] === "d1" && args[1] === "create")).toBe(false);
    expect(commands.some(args => args[0] === "deploy")).toBe(false);
  });
});
