#!/usr/bin/env node
/**
 * Mutant: rotate-token with --allow-widen always audits allow_widen even when
 * the policy did not widen, and omits the widen payload (targets G7 D1).
 */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ auditWidenWithoutDiff: true });
