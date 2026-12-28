#!/usr/bin/env node
/** Mutant: plaintext DBs on disk (targets B2 encryption). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ plaintextDb: true });
