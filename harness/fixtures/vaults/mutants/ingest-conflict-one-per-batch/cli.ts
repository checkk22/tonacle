#!/usr/bin/env node
/** Mutant: counts 1 conflict hit per rejected batch (targets F10). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ingestConflictCountOnePerBatch: true });
