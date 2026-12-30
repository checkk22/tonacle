#!/usr/bin/env node
/** Mutant: replace derived daily totals without checking origin tag (targets E3). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ replaceWithoutDerivedOrigin: true });
