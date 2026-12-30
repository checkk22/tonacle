#!/usr/bin/env node
/** Mutant: reset-audit omits archived_audit_sha256 from audit_reset (targets B11). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ resetAuditSkipsArchiveHash: true });
