#!/usr/bin/env node
/** Mutant: MQTT invalid payloads are stored; reject audits skipped (targets F1). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mqttStoreInvalid: true });
