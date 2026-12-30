#!/usr/bin/env node
/** Mutant: serve skips runtime audit tip/count expectation (targets B12). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipAuditRuntimeTipCheck: true });
