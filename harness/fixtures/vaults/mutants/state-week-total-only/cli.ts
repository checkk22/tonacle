#!/usr/bin/env node
/** Mutant: state-week threshold on total only (targets F14). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ stateWeekTotalOnly: true });
