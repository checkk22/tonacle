import { describe, expect, it } from "vitest";
import { stateWeekPublishableCounts } from "../../src/contracts/state-week.js";
import {
  isForbiddenMqttName,
  isObjectPrototypeName,
  MqttMetricSubscriptionSchema,
  MqttStateSubscriptionSchema,
} from "../../src/contracts/mqtt.js";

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

  it("shares one predicate for prototype values and series or metric names", () => {
    expect(isForbiddenMqttName("prototype")).toBe(true);
    // Case left as-is: "Prototype" is not an Object.prototype own name and is allowed.
    expect(isForbiddenMqttName("Prototype")).toBe(false);
    expect(isForbiddenMqttName("constructor")).toBe(true);
    expect(isForbiddenMqttName("toString")).toBe(true);
    expect(isForbiddenMqttName("front_door")).toBe(false);
    expect(
      MqttStateSubscriptionSchema.safeParse({
        kind: "state",
        id: "door",
        topic: "home/door",
        domain: "home",
        state: "front_door",
        values: ["prototype", "open"],
        sensitivity: "internal",
        source: "esp32",
      }).success,
    ).toBe(false);
    expect(
      MqttStateSubscriptionSchema.safeParse({
        kind: "state",
        id: "door",
        topic: "home/door",
        domain: "home",
        state: "toString",
        values: ["open", "closed"],
        sensitivity: "internal",
        source: "esp32",
      }).success,
    ).toBe(false);
    expect(
      MqttMetricSubscriptionSchema.safeParse({
        kind: "metric",
        id: "hr",
        topic: "health/hr",
        domain: "health",
        metric: "constructor",
        sensitivity: "secret",
        source: "watch",
      }).success,
    ).toBe(false);
    expect(
      MqttMetricSubscriptionSchema.safeParse({
        kind: "metric",
        id: "hr",
        topic: "health/hr",
        domain: "health",
        metric: "heart_rate",
        sensitivity: "secret",
        source: "watch",
      }).success,
    ).toBe(true);
  });
});
