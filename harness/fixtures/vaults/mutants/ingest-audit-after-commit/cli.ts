#!/usr/bin/env node
/** Mutant: /ingest writes allow audit after persisting (targets F9). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ingestAuditAfterCommit: true });
