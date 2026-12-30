#!/usr/bin/env node
/** Mutant: MQTT writes ignore the (domain, source) conflict block (targets F12). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mqttIgnoreConflictBlock: true });
