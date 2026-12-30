#!/usr/bin/env node
/** Mutant: skips week freeze so late points change published weeks (targets D4). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipWeekFreeze: true });
