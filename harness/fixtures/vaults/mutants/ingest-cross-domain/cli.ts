#!/usr/bin/env node
/** Mutant: skips ingest domain binding (targets B6 domain isolation). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipDomainCheck: true });
