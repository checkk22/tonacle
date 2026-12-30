#!/usr/bin/env node
/** Mutant: ranks Garmin/Oura/Whoop below iPhone (targets E2). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ rankWearablesBelowPhone: true });
