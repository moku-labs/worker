/**
 * Unit tests for r2Key — the jurisdiction-aware lookup key of an R2 bucket in the preflight index.
 */
import { describe, expect, it } from "vitest";

import { r2Key } from "../../../infra/keys";

describe("r2Key", () => {
  it("is the bare name for a default bucket (no jurisdiction, or the word 'default')", () => {
    // Bug caught: ordinary buckets keyed with a prefix are judged missing and re-created every deploy.
    expect(r2Key("kitto-assets")).toBe("kitto-assets");
    expect(r2Key("kitto-assets", "default")).toBe("kitto-assets");
  });

  it("prefixes the jurisdiction so an EU bucket never collides with a same-name default bucket", () => {
    // Bug caught: an EU bucket and a default bucket of the same name share one key, so the wrong one is adopted.
    expect(r2Key("kitto-assets", "eu")).toBe("eu:kitto-assets");
  });
});
