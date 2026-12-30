#!/usr/bin/env node
/** Mutant: serve releases directory flock before MQTT/HTTP stop (targets F5). */
import { runVaultCli } from "../../shared/cli-main.js";

runVaultCli({ serveReleaseFlockFirst: true });
