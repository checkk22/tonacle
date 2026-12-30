#!/usr/bin/env node
/** Mutant: future ExportDate deny without export/server clocks (targets E4). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ plainFutureExportDateMessage: true });
