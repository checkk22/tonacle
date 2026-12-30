#!/usr/bin/env node
/** Mutant: accept any casing of the ExportDate tag (targets E4). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ ignoreExportDateTagCase: true });
