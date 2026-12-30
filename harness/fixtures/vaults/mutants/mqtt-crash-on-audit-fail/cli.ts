#!/usr/bin/env node
/** Mutant: MQTT reject audit failure exits serve (targets F5). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mqttCrashOnAuditFail: true });
