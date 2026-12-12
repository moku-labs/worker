/**
 * Unit tests for the Cloudflare REST discovery client (global fetch stubbed).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  type ListableKind,
  listExisting,
  resolveAccount,
  verifyToken,
  workerExists
} from "../../../infra/cloudflare";
import { r2Key } from "../../../infra/keys";

/** All four listable kinds — the default scope for the "lists everything" cases. */
const ALL_KINDS = new Set<ListableKind>(["kv", "d1", "r2", "queue"]);

/** Build a minimal fake Response carrying a JSON body. */
const jsonResponse = (body: unknown, ok = true, status = 200): Response =>
  ({ ok, status, json: () => Promise.resolve(body) }) as unknown as Response;

/** Map a Cloudflare list URL to a representative success body (one existing resource per kind). */
const listBodyFor = (url: string): unknown => {
  if (url.includes("/storage/kv/namespaces")) {
    return { success: true, result: [{ id: "ns1", title: "SESSIONS" }] };
  }
  if (url.includes("/d1/database")) {
    return { success: true, result: [{ uuid: "db-uuid", name: "DB" }] };
  }
  if (url.includes("/r2/buckets")) {
    return { success: true, result: { buckets: [{ name: "assets" }] } };
  }
  return { success: true, result: [{ queue_name: "orders" }] };
};

/** The `cf-r2-jurisdiction` header of every R2 list request, `undefined` when the header is absent. */
const r2Headers = (fetchMock: ReturnType<typeof vi.fn>): Array<string | undefined> =>
  fetchMock.mock.calls
    .filter(([url]) => (url as string).includes("/r2/buckets"))
    .map(([, init]) => (init as RequestInit).headers as Record<string, string>)
    .map(headers => headers["cf-r2-jurisdiction"]);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("resolveAccount", () => {
  it("returns the first accessible account id and name", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ success: true, result: [{ id: "acc-123", name: "Play Co" }] })
        )
    );

    await expect(resolveAccount("token")).resolves.toEqual({ id: "acc-123", name: "Play Co" });
  });

  it("throws a branded error when no account is accessible", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ success: true, result: [] })));

    await expect(resolveAccount("token")).rejects.toThrow("[worker]");
  });

  it("throws with the API error message when the request reports failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ success: false, errors: [{ message: "Invalid token" }] }, false, 403)
        )
    );

    await expect(resolveAccount("token")).rejects.toThrow("Invalid token");
  });
});

describe("verifyToken", () => {
  it("returns the status for an active token", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(jsonResponse({ success: true, result: { id: "t1", status: "active" } }))
    );

    await expect(verifyToken("tok")).resolves.toEqual({ status: "active" });
  });

  it("throws a branded error when the token is rejected", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ success: false, errors: [{ message: "Invalid API Token" }] }, false, 401)
        )
    );

    await expect(verifyToken("bad")).rejects.toThrow("[worker]");
  });
});

describe("listExisting", () => {
  it("indexes kv/d1/r2/queue by identity (kv/d1 carry ids)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => Promise.resolve(jsonResponse(listBodyFor(url))))
    );

    const existing = await listExisting("token", "acc-123", ALL_KINDS);

    expect(existing.kv.get("SESSIONS")).toBe("ns1");
    expect(existing.d1.get("DB")).toBe("db-uuid");
    expect(existing.r2.has("assets")).toBe(true);
    expect(existing.queue.has("orders")).toBe(true);
  });

  it("queries only the declared kinds — an absent kind is never fetched", async () => {
    const fetchMock = vi.fn((url: string) => Promise.resolve(jsonResponse(listBodyFor(url))));
    vi.stubGlobal("fetch", fetchMock);

    const existing = await listExisting("token", "acc-123", new Set<ListableKind>(["kv"]));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0] as string).toContain("/storage/kv/namespaces");
    expect(existing.kv.get("SESSIONS")).toBe("ns1");
    expect(existing.d1.size).toBe(0);
    expect(existing.r2.size).toBe(0);
    expect(existing.queue.size).toBe(0);
  });

  it("sends the bearer token in the Authorization header", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, result: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await listExisting("my-token", "acc-123", new Set<ListableKind>(["kv"]));

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer my-token");
  });

  describe("jurisdictions", () => {
    const R2_ONLY = new Set<ListableKind>(["r2"]);

    it("sends no jurisdiction header by default (the call shape of an app that sets none)", async () => {
      const fetchMock = vi.fn((url: string) => Promise.resolve(jsonResponse(listBodyFor(url))));
      vi.stubGlobal("fetch", fetchMock);

      await listExisting("token", "acc-123", R2_ONLY);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(r2Headers(fetchMock)).toEqual([undefined]);
    });

    it("lists R2 once per requested jurisdiction, with the cf-r2-jurisdiction header only for a set one", async () => {
      const fetchMock = vi.fn((url: string) => Promise.resolve(jsonResponse(listBodyFor(url))));
      vi.stubGlobal("fetch", fetchMock);

      await listExisting("token", "acc-123", R2_ONLY, [undefined, "eu"]);

      // Bug caught: only the default listing is read, so an EU bucket is never found and is re-created.
      expect(r2Headers(fetchMock)).toEqual([undefined, "eu"]);
    });

    it("finds a bucket listed for eu under r2Key(name, 'eu') and NOT under the bare name", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, init: RequestInit) => {
          const jurisdiction = (init.headers as Record<string, string>)["cf-r2-jurisdiction"];
          const buckets = jurisdiction === "eu" ? [{ name: "kitto-eu", jurisdiction: "eu" }] : [];
          return Promise.resolve(jsonResponse({ success: true, result: { buckets } }));
        })
      );

      const existing = await listExisting("token", "acc-123", R2_ONLY, [undefined, "eu"]);

      // Bug caught: an EU bucket is taken for a default one of the same name.
      expect(existing.r2.has(r2Key("kitto-eu", "eu"))).toBe(true);
      expect(existing.r2.has("kitto-eu")).toBe(false);
    });

    it("indexes a no-header listing item reporting jurisdiction 'default' under the bare name", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse({
            success: true,
            result: { buckets: [{ name: "kitto-assets", jurisdiction: "default" }] }
          })
        )
      );

      const existing = await listExisting("token", "acc-123", R2_ONLY);

      // Bug caught: every ordinary bucket is judged missing and re-created on each deploy.
      expect(existing.r2.has("kitto-assets")).toBe(true);
    });

    it("indexes an item with no jurisdiction field under the jurisdiction it was requested for", async () => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            jsonResponse({ success: true, result: { buckets: [{ name: "kitto-eu" }] } })
          )
      );

      const existing = await listExisting("token", "acc-123", R2_ONLY, ["eu"]);

      // Bug caught: such a bucket is judged missing and the deploy tries to create it again.
      expect(existing.r2.has(r2Key("kitto-eu", "eu"))).toBe(true);
      expect(existing.r2.has("kitto-eu")).toBe(false);
    });

    it("keeps the bucket's own reported jurisdiction over the requested one", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse({
            success: true,
            result: { buckets: [{ name: "kitto-assets", jurisdiction: "default" }] }
          })
        )
      );

      const existing = await listExisting("token", "acc-123", R2_ONLY, ["eu"]);

      // Bug caught: a default bucket echoed in an eu listing is adopted as an EU bucket.
      expect(existing.r2.has("kitto-assets")).toBe(true);
      expect(existing.r2.has(r2Key("kitto-assets", "eu"))).toBe(false);
    });

    it("records a reported d1 jurisdiction by database name and skips null, absent and empty ones", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          jsonResponse({
            success: true,
            result: [
              { uuid: "u1", name: "eu-db", jurisdiction: "eu" },
              // eslint-disable-next-line unicorn/no-null -- the Cloudflare list reports `null` for a default database
              { uuid: "u2", name: "null-db", jurisdiction: null },
              { uuid: "u3", name: "bare-db" },
              { uuid: "u4", name: "empty-db", jurisdiction: "" }
            ]
          })
        )
      );

      const existing = await listExisting("token", "acc-123", new Set<ListableKind>(["d1"]));

      expect(existing.d1Jurisdiction).toEqual(new Map([["eu-db", "eu"]]));
      expect(existing.d1.get("null-db")).toBe("u2");
    });
  });
});

describe("workerExists", () => {
  it("returns true when the Worker script exists (200)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ success: true, result: {} })));

    await expect(workerExists("token", "acc-123", "app-dev")).resolves.toBe(true);
  });

  it("returns false when Cloudflare reports the Worker absent (404)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ success: false, errors: [] }, false, 404))
    );

    await expect(workerExists("token", "acc-123", "missing-worker")).resolves.toBe(false);
  });

  it("throws a branded error on a non-404 failure (e.g. 403)", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ success: false, errors: [{ message: "Forbidden" }] }, false, 403)
        )
    );

    await expect(workerExists("token", "acc-123", "app-dev")).rejects.toThrow("[worker]");
  });

  it("scopes the request to the account + worker name with the bearer token", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, result: {} }));
    vi.stubGlobal("fetch", fetchMock);

    await workerExists("my-token", "acc-123", "app-dev");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/accounts/acc-123/workers/scripts/app-dev");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer my-token");
  });
});
