import { describe, expect, it } from "vitest";
import {
  AGGREGATE_FIELDS as ProductAgg,
  STATE_COUNT_FIELDS as ProductState,
  AGGREGATE_GRANULARITIES as ProductGran,
  MAX_ALLOWED_METRICS as ProductMaxMetrics,
  MAX_WEEK_BUCKETS as ProductMaxWeeks,
  CLOSED_DOMAINS as ProductDomains,
  HKDF,
  OPAQUE_PERMISSION_DENIED as ProductDeny,
  POLICY_MODES,
  SQLCIPHER,
  toWireDenial,
} from "../../src/contracts/index.js";
import {
  AGGREGATE_FIELDS as HarnessAgg,
  STATE_COUNT_FIELDS as HarnessState,
  AGGREGATE_GRANULARITIES as HarnessGran,
  APPLE_HEALTH_AUDIT_TOKEN_ID as HarnessAppleId,
  IMPORT_AUDIT_TOKEN_ID as HarnessImportId,
  RESERVED_APPLE_HEALTH_SOURCE as HarnessReservedSource,
  MAX_ALLOWED_METRICS as HarnessMaxMetrics,
  INGEST_CONFLICT_AUDIT_PREFIX as HarnessIngestConflict,
  INGEST_CONFLICT_LIMIT as HarnessIngestConflictLimit,
  INGEST_CONFLICT_RATE_LIMITED_AUDIT_PREFIX as HarnessIngestConflictRate,
  INGEST_CONFLICT_WINDOW_MS as HarnessIngestConflictWindow,
  MQTT_ALLOW_AUDIT_PREFIX as HarnessMqttAllow,
  MQTT_RATE_LIMITED_AUDIT_PREFIX as HarnessMqttRate,
  MQTT_REJECT_AUDIT_PREFIX as HarnessMqttReject,
  MAX_WEEK_BUCKETS as HarnessMaxWeeks,
  CLOSED_DOMAINS as HarnessDomains,
  CRYPTO,
  OPAQUE_PERMISSION_DENIED as HarnessDeny,
  auditChainPayload as HarnessAuditPayload,
  type McpTokenPolicy,
} from "../../harness/lib/contract.js";

import { auditChainPayload as ProductAuditPayload } from "../../src/contracts/audit.js";
import {
  INGEST_CONFLICT_AUDIT_PREFIX as ProductIngestConflict,
  INGEST_CONFLICT_LIMIT as ProductIngestConflictLimit,
  INGEST_CONFLICT_RATE_LIMITED_AUDIT_PREFIX as ProductIngestConflictRate,
  INGEST_CONFLICT_WINDOW_MS as ProductIngestConflictWindow,
} from "../../src/contracts/ingest.js";
import {
  MQTT_ALLOW_AUDIT_PREFIX as ProductMqttAllow,
  MQTT_RATE_LIMITED_AUDIT_PREFIX as ProductMqttRate,
  MQTT_REJECT_AUDIT_PREFIX as ProductMqttReject,
} from "../../src/contracts/mqtt.js";
import { RESERVED_APPLE_HEALTH_SOURCE as ProductReservedSource } from "../../src/contracts/apple-health-source.js";
import { IMPORT_AUDIT_TOKEN_ID as ProductImportId } from "../../src/vault/csv-import.js";
import { APPLE_HEALTH_AUDIT_TOKEN_ID as ProductAppleId } from "../../src/vault/apple-health-parse.js";

describe("product contracts ≡ harness frozen contract", () => {
  it("Domain / CLOSED_DOMAINS", () => {
    expect([...ProductDomains]).toEqual([...HarnessDomains]);
  });

  it("AGGREGATE_FIELDS", () => {
    expect([...ProductAgg]).toEqual([...HarnessAgg]);
  });

  it("STATE_COUNT_FIELDS", () => {
    expect([...ProductState]).toEqual([...HarnessState]);
  });

  it("granularities, week cap, metric allowlist bound and import audit ids", () => {
    expect([...ProductGran]).toEqual([...HarnessGran]);
    expect(ProductMaxWeeks).toBe(HarnessMaxWeeks);
    expect(ProductMaxMetrics).toBe(HarnessMaxMetrics);
    expect(ProductImportId).toBe(HarnessImportId);
    expect(ProductAppleId).toBe(HarnessAppleId);
    expect(ProductReservedSource).toBe(HarnessReservedSource);
  });

  it("MQTT audit id prefixes", () => {
    expect(ProductMqttReject).toBe(HarnessMqttReject);
    expect(ProductMqttAllow).toBe(HarnessMqttAllow);
    expect(ProductMqttRate).toBe(HarnessMqttRate);
  });

  it("ingest conflict audit prefixes and rate-limit constants", () => {
    expect(ProductIngestConflict).toBe(HarnessIngestConflict);
    expect(ProductIngestConflictRate).toBe(HarnessIngestConflictRate);
    expect(ProductIngestConflictLimit).toBe(HarnessIngestConflictLimit);
    expect(ProductIngestConflictWindow).toBe(HarnessIngestConflictWindow);
  });

  it("auditChainPayload length-prefix form", () => {
    const sample = {
      id: 7,
      decision: "deny" as const,
      token_id: "mqtt:reject:retained:sub:hr",
      ts: "2026-01-01T00:00:00.000Z",
      prev_hmac: "GENESIS",
    };
    expect(ProductAuditPayload(sample)).toBe(HarnessAuditPayload(sample));
  });

  it("OPAQUE_PERMISSION_DENIED wire shape", () => {
    expect(toWireDenial(ProductDeny)).toEqual(HarnessDeny);
  });

  it("HKDF / SQLCipher constants (audit SQLCipher info)", () => {
    expect(SQLCIPHER.cipher).toBe(CRYPTO.cipher);
    expect(HKDF.salt).toBe(CRYPTO.hkdfSalt);
    expect(HKDF.auditInfo).toBe(CRYPTO.auditInfo);
    for (const d of ProductDomains) {
      expect(HKDF.domainInfo(d)).toBe(CRYPTO.domainInfo(d));
    }
  });

  it("policy modes match harness", () => {
    const harness: McpTokenPolicy["mode"][] = ["filtered", "aggregate_only"];
    expect([...POLICY_MODES].sort()).toEqual([...harness].sort());
  });
});
