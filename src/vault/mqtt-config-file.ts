import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { MqttConfigSchema, type MqttConfig } from "../contracts/mqtt.js";

/**
 * Load `--mqtt-config`: O_NOFOLLOW (no symlink), fstat mode/owner on the open
 * descriptor (no path stat), then parse. `expectedUid` is injectable for tests.
 */
export function readMqttConfigFile(
  file: string,
  expectedUid: number | undefined = process.getuid?.(),
): MqttConfig {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new Error("mqtt config must be a regular file (symlinks refused)");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error("mqtt config must be a regular file (symlinks refused)");
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error("mqtt config file mode must deny group/other (e.g. 0600)");
    }
    if (expectedUid !== undefined && st.uid !== expectedUid) {
      throw new Error("mqtt config file must be owned by the current user");
    }
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(fd, "utf8"));
    } catch {
      throw new Error("mqtt config is not valid JSON");
    }
    const parsed = MqttConfigSchema.safeParse(json);
    if (!parsed.success) {
      throw new Error(`invalid mqtt config: ${parsed.error.issues[0]?.message ?? "rejected"}`);
    }
    return parsed.data;
  } finally {
    closeSync(fd);
  }
}
