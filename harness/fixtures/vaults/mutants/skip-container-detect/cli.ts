#!/usr/bin/env node
/** Mutant: accepts 0.0.0.0 with --container-bind-any without container detection (targets I1). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipContainerDetect: true });
