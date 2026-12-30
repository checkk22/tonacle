#!/usr/bin/env node
/** Mutant: reset-audit still refuses when only audit.db is missing (targets B16). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ refuseMissingAuditReset: true });
