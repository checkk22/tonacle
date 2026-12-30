#!/usr/bin/env node
/** Mutant: state-week per-value totals only, ignore sensitivity bands (targets F16). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ stateWeekValueOnly: true });
