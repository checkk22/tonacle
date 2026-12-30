import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { MqttConfigSchema, type MqttConfig } from "../contracts/mqtt.js";

function errnoCode(err: unknown): string | undefined {
  if (err !== null && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Open a trusted path with `O_NOFOLLOW|O_NONBLOCK`, then `fstat` the descriptor:
 * regular file only (`S_ISREG`), mode must deny group/other, owner must match
 * `expectedUid`. Returns the file bytes (caller parses).
 */
export function readTrustedFileBytes(
  file: string,
  expectedUid: number | undefined = process.getuid?.(),
  label = "mqtt file",
): Buffer {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = errnoCode(err);
    if (code === "EACCES") {
      throw new Error(`${label} not readable`);
    }
    if (code === "ELOOP") {
      throw new Error(`${label} must be a regular file (symlinks refused)`);
    }
    throw new Error(`${label} must be a regular file (symlinks refused)`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`${label} must be a regular file (symlinks refused)`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`${label} mode must deny group/other (e.g. 0600)`);
    }
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      throw new Error(`${label} must be owned by the current user`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Load `--mqtt-config`.
 *
 * Opens with `O_NOFOLLOW|O_NONBLOCK`, then `fstat` on the open descriptor:
 * regular file only (`S_ISREG` / `isFile()` — FIFO/socket refused), mode must
 * deny group/other, owner must match `expectedUid`.
 *
 * `O_NOFOLLOW` only protects the final path element (a symlink directory
 * component earlier in the path is still followed). `expectedUid` is
 * injectable for tests.
 */
export function readMqttConfigFile(
  file: string,
  expectedUid: number | undefined = process.getuid?.(),
): MqttConfig {
  const bytes = readTrustedFileBytes(file, expectedUid, "mqtt config");
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("mqtt config is not valid JSON");
  }
  const parsed = MqttConfigSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`invalid mqtt config: ${parsed.error.issues[0]?.message ?? "rejected"}`);
  }
  return parsed.data;
}

/** Read `broker.ca` PEM once at bridge startup (same path trust as the config). */
export function readMqttCaFile(
  file: string,
  expectedUid: number | undefined = process.getuid?.(),
): Buffer {
  return readTrustedFileBytes(file, expectedUid, "mqtt ca");
}
