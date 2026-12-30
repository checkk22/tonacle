#!/usr/bin/env node
/** Mutant: vaultFilePresent follows symlinks via statSync (targets B15). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ followVaultSymlinks: true });
