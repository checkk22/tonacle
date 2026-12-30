#!/usr/bin/env node
/** Mutant: accept prototype / Object.prototype MQTT series, metric and state names (targets F19). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ mqttAllowForbiddenMqttNames: true });
