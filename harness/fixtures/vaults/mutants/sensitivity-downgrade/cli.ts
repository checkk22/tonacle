#!/usr/bin/env node
/** Mutant: skips ingest sensitivity floor raise (targets B6). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipSensitivityFloor: true });
