#!/usr/bin/env node
/** Mutant: conflict rate limit is per token, not (domain, source) (targets F10). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ingestConflictLimitPerToken: true });
