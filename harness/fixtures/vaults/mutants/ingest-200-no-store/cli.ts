#!/usr/bin/env node
/** Mutant: /ingest returns 2xx without persisting events (targets A / witness). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ skipPersistIngest: true });
