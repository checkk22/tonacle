#!/usr/bin/env node
/** Mutant: /ingest keys and budget use raw wire source (targets F10). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ingestRawSourceKey: true });
