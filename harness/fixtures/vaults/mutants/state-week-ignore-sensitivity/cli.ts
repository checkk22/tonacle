#!/usr/bin/env node
/** Mutant: state-week publishes all sensitivity bands (targets F17). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ stateWeekIgnoreSensitivity: true });
