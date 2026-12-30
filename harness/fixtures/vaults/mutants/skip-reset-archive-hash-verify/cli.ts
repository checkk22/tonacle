#!/usr/bin/env node
/** Mutant: open/verify skip re-hash of audit_reset archives (targets B14). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipResetArchiveHashVerify: true });
