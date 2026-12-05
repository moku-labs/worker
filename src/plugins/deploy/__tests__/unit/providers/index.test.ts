/**
 * Unit tests for the provider deletion dispatcher (destroyResource → per-kind delete adapter).
 */
import { describe, expect, it, vi } from "vitest";

import { destroyResource } from "../../../providers";

vi.mock("../../../runner", () => ({
  runWrangler: vi.fn().mockResolvedValue(""),
  runWranglerYes: vi.fn().mockResolvedValue("")
}));

// Wraps the real adapter in a spy: behaviour is unchanged, but the call shape becomes observable.
vi.mock("../../../providers/r2", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../providers/r2")>();
  return { ...actual, deleteR2: vi.fn(actual.deleteR2) };
});

import { deleteR2 } from "../../../providers/r2";
import { runWrangler, runWranglerYes } from "../../../runner";

describe("destroyResource", () => {
  it("routes a KV ref to a namespace delete by its captured id", async () => {
    await destroyResource({
      resource: { kind: "kv", name: "cache-dev", binding: "CACHE" },
      id: "ns-1"
    });

    expect(runWrangler).toHaveBeenCalledWith([
      "kv",
      "namespace",
      "delete",
      "--namespace-id",
      "ns-1",
      "-y"
    ]);
  });

  it("throws when a KV ref carries no captured namespace id", async () => {
    await expect(
      destroyResource({ resource: { kind: "kv", name: "cache-dev", binding: "CACHE" } })
    ).rejects.toThrow(/no namespace id/iu);
  });

  it("routes a D1 ref to d1 delete by name", async () => {
    await destroyResource({ resource: { kind: "d1", name: "db-dev", binding: "DB" } });

    expect(runWrangler).toHaveBeenCalledWith(["d1", "delete", "db-dev", "-y"]);
  });

  it("routes an R2 ref to r2 bucket delete (auto-confirmed)", async () => {
    await destroyResource({ resource: { kind: "r2", name: "files-dev", binding: "FILES" } });

    expect(runWranglerYes).toHaveBeenCalledWith(["r2", "bucket", "delete", "files-dev"]);
  });

  it("calls deleteR2 with the name alone when the bucket has no jurisdiction", async () => {
    vi.mocked(deleteR2).mockClear();

    await destroyResource({ resource: { kind: "r2", name: "files-dev", binding: "FILES" } });

    // Bug caught: the no-jurisdiction call shape changes (a second argument is always passed).
    expect(vi.mocked(deleteR2).mock.calls).toEqual([["files-dev"]]);
  });

  it("passes the bucket's jurisdiction to the R2 delete", async () => {
    // Bug caught: teardown asks the default jurisdiction for a bucket that lives in the EU.
    await destroyResource({
      resource: { kind: "r2", name: "files-dev", binding: "FILES", jurisdiction: "eu" }
    });

    expect(runWranglerYes).toHaveBeenCalledWith([
      "r2",
      "bucket",
      "delete",
      "files-dev",
      "--jurisdiction",
      "eu"
    ]);
  });

  it("routes a queue ref to queues delete (auto-confirmed)", async () => {
    await destroyResource({ resource: { kind: "queue", name: "jobs-dev", binding: "JOBS" } });

    expect(runWranglerYes).toHaveBeenCalledWith(["queues", "delete", "jobs-dev"]);
  });

  it("throws for a Durable Object ref (removed with the Worker, not individually)", async () => {
    await expect(
      destroyResource({ resource: { kind: "do", binding: "ROOM", className: "Room" } })
    ).rejects.toThrow(/removed with the Worker/iu);
  });
});
