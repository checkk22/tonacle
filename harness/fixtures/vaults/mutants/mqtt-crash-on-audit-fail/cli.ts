#!/usr/bin/env node
/**
 * Mutant: journal SQLite abort is not treated as desync, so serve stays up
 * after a reject-path audit failure (targets F6; was the pre-R2 product).
 */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipAuditJournalIoDesync: true });
