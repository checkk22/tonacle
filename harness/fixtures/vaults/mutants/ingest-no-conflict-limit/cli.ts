#!/usr/bin/env node
/** Mutant: /ingest never rate-limits conflicts (targets F10). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipIngestConflictRateLimit: true });
