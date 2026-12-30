#!/usr/bin/env node
/** Mutant: reset-audit deletes the broken journal instead of archiving (targets B11). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ resetAuditDeletesBroken: true });
