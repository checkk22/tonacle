#!/usr/bin/env node
/** Mutant: treats TONACLE_IN_CONTAINER as container proof (targets I1). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ trustEnvContainer: true });
