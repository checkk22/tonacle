import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Single source of truth: on-disk migration files beside this module. */
export function domainMigrationSql(): string {
  return readFileSync(path.join(here, "001_domain.sql"), "utf8");
}

export function auditMigrationSql(): string {
  return readFileSync(path.join(here, "001_audit.sql"), "utf8");
}

export function controlMigrationSql(): string {
  return readFileSync(path.join(here, "001_control.sql"), "utf8");
}

export function domainFloorMigrationSql(): string {
  return readFileSync(path.join(here, "002_domain_floor.sql"), "utf8");
}

export function trustedMigrationSqlSet(): ReadonlySet<string> {
  return new Set([
    domainMigrationSql(),
    domainFloorMigrationSql(),
    auditMigrationSql(),
    controlMigrationSql(),
  ]);
}
