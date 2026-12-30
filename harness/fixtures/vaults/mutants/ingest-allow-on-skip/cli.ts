#!/usr/bin/env node
/** Mutant: /ingest re-audits allow on identical duplicate replay (targets F11). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ingestAllowOnSkip: true });
