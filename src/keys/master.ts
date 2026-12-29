import { readFileSync, readSync, fstatSync } from "node:fs";
import type { MasterKeySource } from "../contracts/keys.js";

/** Forbidden: argv plaintext or env master keys (harness B7). */
export function rejectForbiddenMasterKeyMaterial(argv: readonly string[]): void {
  if (argv.includes("--master-key")) {
    throw new Error(
      "refusing --master-key; use --master-key-file, --master-key-fd, or --master-key-stdin",
    );
  }
  if (process.env["TONACLE_MASTER_KEY"] || process.env["MASTER_KEY"]) {
    throw new Error("refusing master key via environment variables");
  }
}

export function parseMasterKeySource(argv: readonly string[]): MasterKeySource {
  rejectForbiddenMasterKeyMaterial(argv);
  const fileIdx = argv.indexOf("--master-key-file");
  if (fileIdx !== -1) {
    const p = argv[fileIdx + 1];
    if (!p) throw new Error("missing --master-key-file path");
    return { via: "file", path: p, mode: 0o600 };
  }
  const fdIdx = argv.indexOf("--master-key-fd");
  if (fdIdx !== -1) {
    const fdRaw = argv[fdIdx + 1];
    if (!fdRaw) throw new Error("missing --master-key-fd");
    return { via: "fd", fd: Number(fdRaw) };
  }
  if (argv.includes("--master-key-stdin")) {
    return { via: "stdin" };
  }
  throw new Error(
    "master key required via --master-key-file, --master-key-fd, or --master-key-stdin",
  );
}

export function resolveMasterKey(source: MasterKeySource): Uint8Array {
  if (source.via === "file") {
    const text = readFileSync(source.path, "utf8").trim();
    return Buffer.from(text, "utf8");
  }
  if (source.via === "fd") {
    const st = fstatSync(source.fd);
    const size = Number(st.size) > 0 ? Math.min(Number(st.size), 65536) : 4096;
    const buf = Buffer.alloc(size);
    const n = readSync(source.fd, buf, 0, buf.length, null);
    return Buffer.from(buf.subarray(0, n).toString("utf8").trim(), "utf8");
  }
  const text = readFileSync(0, "utf8").trim();
  return Buffer.from(text, "utf8");
}
