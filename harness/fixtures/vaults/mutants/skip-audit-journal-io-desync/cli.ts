#!/usr/bin/env node
/** Mutant: journal unlink/rename/truncate does not desync serve (targets B13). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipAuditJournalIoDesync: true });
