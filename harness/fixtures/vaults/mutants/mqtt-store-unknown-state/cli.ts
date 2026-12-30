#!/usr/bin/env node
/** Mutant: unknown MQTT state values are stored (targets F13). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mqttStoreUnknownState: true });
