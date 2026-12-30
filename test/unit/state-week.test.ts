import { describe, expect, it } from "vitest";
import { stateWeekPublishableCounts } from "../../src/contracts/state-week.js";
import { isObjectPrototypeName, MqttStateSubscriptionSchema } from "../../src/contracts/mqtt.js";

describe("stateWeekPublishableCounts", () => {
  it("omits 4 closed + 1 open", () => {
    const points = [
      ...Array.from({ length: 4 }, () => ({
        value: "closed",
        sensitivity: "internal" as const,
      })),
      { value: "open", sensitivity: "internal" as const },
    ];
    expect(stateWeekPublishableCounts(points, 5, ["internal"])).toBeNull();
  });

  it("omits 4 present + 1 absent", () => {
    const points = [
      ...Array.from({ length: 4 }, () => ({
        value: "present",
        sensitivity: "internal" as const,
      })),
      { value: "absent", sensitivity: "internal" as const },
    ];
    expect(stateWeekPublishableCounts(points, 5, ["internal"])).toBeNull();
  });

  it("omits 4 internal + 1 secret for both publish caps", () => {
    const points = [
      ...Array.from({ length: 4 }, () => ({
        value: "open",
        sensitivity: "internal" as const,
      })),
      { value: "open", sensitivity: "secret" as const },
    ];
    expect(stateWeekPublishableCounts(points, 5, ["internal"])).toBeNull();
    expect(
      stateWeekPublishableCounts(points, 5, ["public", "internal", "secret"]),
    ).toBeNull();
  });

  it("omits 167 closed + 1 open", () => {
    const points = [
      ...Array.from({ length: 167 }, () => ({
        value: "closed",
        sensitivity: "internal" as const,
      })),
      { value: "open", sensitivity: "internal" as const },
    ];
    expect(stateWeekPublishableCounts(points, 5, ["internal"])).toBeNull();
  });

  it("publishes 5+5", () => {
    const points = [
      ...Array.from({ length: 5 }, () => ({
        value: "open",
        sensitivity: "internal" as const,
      })),
      ...Array.from({ length: 5 }, () => ({
        value: "closed",
        sensitivity: "internal" as const,
      })),
    ];
    expect(stateWeekPublishableCounts(points, 5, ["internal"])).toEqual({
      open: 5,
      closed: 5,
    });
  });

  it("counts five constructor values via null-object map", () => {
    const points = Array.from({ length: 5 }, () => ({
      value: "constructor",
      sensitivity: "internal" as const,
    }));
    expect(stateWeekPublishableCounts(points, 5, ["internal"])).toEqual({
      constructor: 5,
    });
  });
});

describe("Object.prototype state values", () => {
  it("refuses constructor and other Object.prototype names at config", () => {
    expect(isObjectPrototypeName("constructor")).toBe(true);
    expect(isObjectPrototypeName("open")).toBe(false);
    const parsed = MqttStateSubscriptionSchema.safeParse({
      kind: "state",
      id: "door",
      topic: "home/door",
      domain: "home",
      state: "front_door",
      values: ["constructor", "open"],
      sensitivity: "internal",
      source: "esp32",
    });
    expect(parsed.success).toBe(false);
  });
});
