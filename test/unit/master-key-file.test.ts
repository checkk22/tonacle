/** D1: --master-key-file opens with O_NOFOLLOW; symlinks refused. */
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keyProvider } from "../../src/vault/keys.js";

describe("master key file open (D1)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function workspace(): string {
    const root = mkdtempSync(path.join(tmpdir(), "tonacle-master-key-"));
    dirs.push(root);
    return root;
  }

  it("accepts a regular file mode 0600", async () => {
    const root = workspace();
    const key = path.join(root, "master");
    writeFileSync(key, "unit-master-key-value\n", { mode: 0o600 });
    chmodSync(key, 0o600);
    const buf = await keyProvider.resolveMasterKey({ via: "file", path: key, mode: 0o600 });
    expect(Buffer.from(buf).toString("utf8")).toBe("unit-master-key-value");
  });

  it("accepts a regular file mode 0400", async () => {
    const root = workspace();
    const key = path.join(root, "master");
    writeFileSync(key, "unit-master-key-value\n", { mode: 0o400 });
    chmodSync(key, 0o400);
    const buf = await keyProvider.resolveMasterKey({ via: "file", path: key, mode: 0o400 });
    expect(Buffer.from(buf).toString("utf8")).toBe("unit-master-key-value");
  });

  it("refuses a symlink final path element (O_NOFOLLOW)", async () => {
    const root = workspace();
    const real = path.join(root, "real");
    const link = path.join(root, "link");
    writeFileSync(real, "unit-master-key-value\n", { mode: 0o600 });
    chmodSync(real, 0o600);
    symlinkSync(real, link);
    await expect(
      keyProvider.resolveMasterKey({ via: "file", path: link, mode: 0o600 }),
    ).rejects.toThrow(/symlink|regular file/i);
  });
});
