#!/usr/bin/env node
/** Mutant: all domain DBs share the health SQLCipher key (targets B2 key isolation). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ sharedDomainKey: true });
