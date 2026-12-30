#!/usr/bin/env node
/** Mutant: serve skips audit authenticity check at open (targets B9). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipAuditOpenAuthenticCheck: true });
