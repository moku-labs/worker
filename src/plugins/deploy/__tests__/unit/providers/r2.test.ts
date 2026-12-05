/**
 * Unit tests for the R2 provider adapter (provision + upload).
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deleteR2, provisionR2, uploadDirToR2 } from "../../../providers/r2";

vi.mock("../../../runner", () => ({
  runWrangler: vi.fn().mockResolvedValue("r2 bucket created: ASSETS"),
  runWranglerYes: vi.fn().mockResolvedValue("Deleted bucket tracker-files")
}));

import { runWrangler, runWranglerYes } from "../../../runner";

// ─────────────────────────────────────────────────────────────────────────────
// Temp directory for upload tests
// ─────────────────────────────────────────────────────────────────────────────

let tmpDir: string;
let uniqueDirId = 0;

beforeEach(async () => {
  uniqueDirId += 1;
  tmpDir = path.join(tmpdir(), `moku-r2-test-${Date.now()}-${uniqueDirId}`);
  await mkdir(tmpDir, { recursive: true });
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// provisionR2
// ─────────────────────────────────────────────────────────────────────────────

describe("provisionR2", () => {
  it("calls runWrangler with r2 bucket create args (by resource name)", async () => {
    await provisionR2({ kind: "r2", name: "tracker-files", binding: "ASSETS" }, false);

    expect(runWrangler).toHaveBeenCalledWith(
      expect.arrayContaining(["r2", "bucket", "create", "tracker-files"])
    );
  });

  it("resolves without throwing", async () => {
    await expect(
      provisionR2({ kind: "r2", name: "tracker-files", binding: "ASSETS" }, false)
    ).resolves.toBeUndefined();
  });

  it("passes ci flag through (does not throw in ci mode)", async () => {
    await expect(
      provisionR2({ kind: "r2", name: "tracker-bucket", binding: "BUCKET" }, true)
    ).resolves.toBeUndefined();
  });

  it("creates an unrestricted bucket with exactly the old argument array", async () => {
    await provisionR2({ kind: "r2", name: "tracker-files", binding: "ASSETS" }, false);

    expect(runWrangler).toHaveBeenLastCalledWith(["r2", "bucket", "create", "tracker-files"]);
  });

  it("creates a bucket in its jurisdiction with --jurisdiction <j>", async () => {
    // Bug caught: an EU bucket is created in the default jurisdiction.
    await provisionR2(
      { kind: "r2", name: "tracker-files", binding: "ASSETS", jurisdiction: "eu" },
      false
    );

    expect(runWrangler).toHaveBeenLastCalledWith([
      "r2",
      "bucket",
      "create",
      "tracker-files",
      "--jurisdiction",
      "eu"
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// deleteR2
// ─────────────────────────────────────────────────────────────────────────────

describe("deleteR2", () => {
  it("calls runWranglerYes with r2 bucket delete <name> (no -y flag; prompt is auto-answered)", async () => {
    await deleteR2("tracker-files-dev");

    expect(runWranglerYes).toHaveBeenCalledWith(["r2", "bucket", "delete", "tracker-files-dev"]);
  });

  it("propagates a non-empty-bucket failure so the caller can capture it", async () => {
    vi.mocked(runWranglerYes).mockRejectedValueOnce(
      new Error(
        "[worker] wrangler exited with code 1.\n  The bucket you tried to delete is not empty"
      )
    );

    await expect(deleteR2("tracker-files-dev")).rejects.toThrow(/not empty/u);
  });

  it("passes --jurisdiction <j> when the bucket lives in one", async () => {
    // Bug caught: teardown asks the default jurisdiction for a bucket that lives in the EU.
    await deleteR2("tracker-files-dev", "eu");

    expect(runWranglerYes).toHaveBeenLastCalledWith([
      "r2",
      "bucket",
      "delete",
      "tracker-files-dev",
      "--jurisdiction",
      "eu"
    ]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// uploadDirToR2
// ─────────────────────────────────────────────────────────────────────────────

describe("uploadDirToR2", () => {
  it("returns 0 when the directory is empty", async () => {
    const count = await uploadDirToR2("ASSETS", tmpDir);

    expect(count).toBe(0);
  });

  it("returns the number of files in the directory", async () => {
    await writeFile(path.join(tmpDir, "a.txt"), "hello");
    await writeFile(path.join(tmpDir, "b.txt"), "world");

    const count = await uploadDirToR2("ASSETS", tmpDir);

    expect(count).toBe(2);
  });

  it("walks nested subdirectories and counts all files", async () => {
    const subDir = path.join(tmpDir, "sub");
    await mkdir(subDir, { recursive: true });
    await writeFile(path.join(tmpDir, "root.txt"), "root");
    await writeFile(path.join(subDir, "nested.txt"), "nested");

    const count = await uploadDirToR2("ASSETS", tmpDir);

    expect(count).toBe(2);
  });

  it("calls runWrangler with r2 object put args for each file", async () => {
    await writeFile(path.join(tmpDir, "index.html"), "<html/>");

    await uploadDirToR2("ASSETS", tmpDir);

    expect(runWrangler).toHaveBeenCalledWith(expect.arrayContaining(["r2", "object", "put"]));
  });

  it("puts each file with exactly the old argument array when no jurisdiction is given", async () => {
    const file = path.join(tmpDir, "index.html");
    await writeFile(file, "<html/>");

    await uploadDirToR2("ASSETS", tmpDir);

    expect(runWrangler).toHaveBeenLastCalledWith([
      "r2",
      "object",
      "put",
      "ASSETS/index.html",
      "--file",
      file
    ]);
  });

  it("passes --jurisdiction <j> after --file on every put", async () => {
    // Bug caught: files are put into a default-jurisdiction bucket that does not exist.
    const first = path.join(tmpDir, "a.txt");
    const second = path.join(tmpDir, "b.txt");
    await writeFile(first, "a");
    await writeFile(second, "b");

    await uploadDirToR2("ASSETS", tmpDir, "eu");

    expect(runWrangler).toHaveBeenCalledWith([
      "r2",
      "object",
      "put",
      "ASSETS/a.txt",
      "--file",
      first,
      "--jurisdiction",
      "eu"
    ]);
    expect(runWrangler).toHaveBeenCalledWith([
      "r2",
      "object",
      "put",
      "ASSETS/b.txt",
      "--file",
      second,
      "--jurisdiction",
      "eu"
    ]);
  });
});
