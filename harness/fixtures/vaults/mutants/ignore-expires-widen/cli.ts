#!/usr/bin/env node
/** Mutant: rotate-token ignores expiry renewal beyond origin duration (targets G9). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ignoreExpiresWiden: true });
