#!/usr/bin/env node
/**
 * Preuve réelle : Mosquitto (ACL) + Home Assistant + tonacle serve.
 * - publish par l’utilisateur `tonacle` refusé
 * - entité non listée (light.kitchen) n’écrit pas le coffre
 * - porte / présence HA → import MQTT + audit
 * - lecture MCP de comptes hebdo (semaine ISO close, seed produit)
 * - mqtt_statestream retain → rejet `retained` (publish mimétique + note source)
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mqtt from "mqtt";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOC = path.resolve(__dirname, "..");
const REPO = path.resolve(DOC, "../..");
const BIN = path.join(REPO, "dist/src/cli.js");
const COMPOSE = path.join(DOC, "docker-compose.yml");
const HA_CFG = path.join(DOC, "homeassistant");
const MOSQ = path.join(DOC, "mosquitto");

const HA_USER = "ha";
const TONACLE_USER = "tonacle";
const TOPIC_DOOR = "tonacle/home/front_door";
const TOPIC_PRESENCE = "tonacle/home/presence";
/** Filled by writePasswd() — same shell commands as the README. */
let HA_PASS = "";
let TONACLE_PASS = "";
let PROBE_PASS = "";

const evidence = { steps: [] };
function note(step, data = {}) {
  evidence.steps.push({ step, ...data, at: new Date().toISOString() });
  console.log(`==> ${step}`, Object.keys(data).length ? JSON.stringify(data) : "");
}

function sh(cmd, opts = {}) {
  const r = spawnSync(cmd, {
    shell: true,
    encoding: "utf8",
    ...opts,
  });
  return r;
}

function docker(args, opts = {}) {
  return sh(`sudo docker ${args}`, opts);
}

const COMPOSE_PROOF = path.join(DOC, "docker-compose.proof.yml");

function compose(args, opts = {}) {
  return sh(
    `sudo docker compose -f ${JSON.stringify(COMPOSE)} -f ${JSON.stringify(COMPOSE_PROOF)} ${args}`,
    {
      cwd: DOC,
      ...opts,
    },
  );
}

async function sleep(ms) {
  await new Promise((r) => setTimeout(r, ms));
}

async function waitHttp(url, pred, timeoutMs = 180_000) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      last = `${res.status}`;
      const body = await res.text();
      if (pred(res, body)) return { res, body };
    } catch (e) {
      last = String(e);
    }
    await sleep(1_500);
  }
  throw new Error(`timeout waiting for ${url}: ${last}`);
}

async function haJson(base, method, pathname, token, body) {
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, text };
}

async function haToken(base, code) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: `${base}/`,
  });
  const res = await fetch(`${base}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json, text };
}

function writePasswd() {
  // Run the README bash block from docs/home-assistant-mqtt/ verbatim
  // (plus a proof-only `probe` login inserted before the documented chown/chmod).
  const passwd = path.join(MOSQ, "passwd");
  rmSync(passwd, { force: true });
  const script = [
    `cd ${JSON.stringify(DOC)}`,
    'HA_PASS="$(openssl rand -base64 24)"',
    'TONACLE_PASS="$(openssl rand -base64 24)"',
    'PROBE_PASS="$(openssl rand -base64 24)"',
    'mosquitto_passwd -b -c mosquitto/passwd ha "$HA_PASS"',
    'mosquitto_passwd -b mosquitto/passwd tonacle "$TONACLE_PASS"',
    'mosquitto_passwd -b mosquitto/passwd probe "$PROBE_PASS"',
    "sudo chown 1883:1883 mosquitto/passwd",
    "sudo chmod 0640 mosquitto/passwd",
    'printf "%s\\n%s\\n%s\\n" "$HA_PASS" "$TONACLE_PASS" "$PROBE_PASS"',
  ].join("\n");
  const r = spawnSync(script, { shell: "/bin/bash", encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`passwd (README commands) failed: ${r.stderr || r.stdout}`);
  }
  const lines = (r.stdout || "").trim().split("\n").filter(Boolean);
  if (lines.length < 3) {
    throw new Error(`passwd script did not print three secrets: ${JSON.stringify(r.stdout)}`);
  }
  HA_PASS = lines[lines.length - 3];
  TONACLE_PASS = lines[lines.length - 2];
  PROBE_PASS = lines[lines.length - 1];
}

function writeProofAcl() {
  // Same rules as mosquitto/acl, plus a read-only probe for the denial test.
  const aclProof = path.join(MOSQ, "acl.proof");
  writeFileSync(
    aclProof,
    `${readFileSync(path.join(MOSQ, "acl"), "utf8").trim()}

# Proof-only observer (not for production).
user probe
topic read #
`,
  );
  // Same ownership model as passwd (eclipse-mosquitto:2 → 1883).
  const own = sh(
    `sudo chown 1883:1883 ${JSON.stringify(aclProof)} && sudo chmod 0640 ${JSON.stringify(aclProof)}`,
  );
  if (own.status !== 0) {
    throw new Error(`acl.proof ownership failed: ${own.stderr || own.stdout}`);
  }
}

function mqttOnce(urlOpts, fn) {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect("mqtt://127.0.0.1:1883", {
      reconnectPeriod: 0,
      ...urlOpts,
    });
    const fail = (e) => {
      try {
        c.end(true);
      } catch {
        // ignore
      }
      reject(e);
    };
    c.once("error", fail);
    c.once("connect", () => {
      Promise.resolve(fn(c))
        .then((v) => {
          c.end(true);
          resolve(v);
        })
        .catch(fail);
    });
  });
}

function writeHaStorage() {
  const storage = path.join(HA_CFG, ".storage");
  mkdirSync(storage, { recursive: true });
  // MQTT config entry. Proof overlay maps host.docker.internal to the host
  // gateway so HA reaches the published broker port even if ICC is blocked.
  writeFileSync(
    path.join(storage, "core.config_entries"),
    JSON.stringify(
      {
        version: 1,
        minor_version: 1,
        key: "core.config_entries",
        data: {
          entries: [
            {
              entry_id: "01TONACLEMQTTDEMO0000000000",
              version: 1,
              minor_version: 2,
              domain: "mqtt",
              title: "Mosquitto",
              data: {
                // Host-published 127.0.0.1:1883; HA proof overlay uses network_mode: host.
                broker: "127.0.0.1",
                port: 1883,
                username: HA_USER,
                password: HA_PASS,
                discovery: false,
                keepalive: 60,
                protocol: "3.1.1",
              },
              options: {},
              pref_disable_new_entities: false,
              pref_disable_polling: false,
              source: "user",
              unique_id: null,
              disabled_by: null,
            },
          ],
        },
      },
      null,
      2,
    ),
  );
}

function admin(vaultDir, master, args) {
  const r = spawnSync(
    process.execPath,
    [BIN, ...args, "--data-dir", vaultDir, "--master-key-file", master],
    { encoding: "utf8" },
  );
  if (r.status !== 0) {
    throw new Error(`admin ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  }
  return r.stdout;
}

let serve;

async function main() {
  if (!existsSync(BIN)) {
    note("build");
    const b = sh("npm run build", { cwd: REPO });
    if (b.status !== 0) throw new Error(b.stderr || b.stdout);
  }

  writePasswd();
  writeProofAcl();
  sh(`sudo rm -rf ${JSON.stringify(path.join(HA_CFG, ".storage"))}`);
  writeHaStorage();
  note("passwd+acl ready");

  note("compose down");
  compose("down -v", { stdio: "ignore" });
  note("compose up");
  let up = compose("up -d");
  if (up.status !== 0) {
    throw new Error(`compose up failed: ${up.stderr || up.stdout}`);
  }

  // R1: 127.0.0.1:1883 must not answer on a non-loopback host address.
  {
    const lanIps = Object.values(networkInterfaces())
      .flat()
      .filter((a) => a && a.family === "IPv4" && !a.internal)
      .map((a) => a.address);
    evidence.lanIps = lanIps;
    for (const ip of lanIps) {
      const probe = await new Promise((resolve) => {
        const c = mqtt.connect(`mqtt://${ip}:1883`, {
          username: TONACLE_USER,
          password: TONACLE_PASS,
          reconnectPeriod: 0,
          connectTimeout: 2_000,
        });
        const done = (ok, detail) => {
          try {
            c.end(true);
          } catch {
            // ignore
          }
          resolve({ ip, ok, detail });
        };
        c.once("connect", () => done(true, "connected"));
        c.once("error", (e) => done(false, String(e?.message || e)));
        setTimeout(() => done(false, "timeout"), 2_500);
      });
      note("LAN MQTT probe", probe);
      if (probe.ok) {
        throw new Error(`MQTT reachable on LAN address ${ip}:1883 — expected 127.0.0.1 bind only`);
      }
    }
    evidence.lanMqttUnreachable = true;
  }

  const haBase = "http://127.0.0.1:8123";
  note("wait Home Assistant");
  await waitHttp(haBase, (res) => res.status === 200 || res.status === 302);
  // Onboarding may still be running.
  await sleep(5_000);

  let token;
  {
    const onboard = await haJson(haBase, "GET", "/api/onboarding", null);
    note("onboarding status", { status: onboard.status, body: onboard.json });
    if (onboard.status === 200 && Array.isArray(onboard.json) && onboard.json.length) {
      const create = await haJson(haBase, "POST", "/api/onboarding/users", null, {
        client_id: `${haBase}/`,
        name: "Admin",
        username: "admin",
        password: "adminadmin",
        language: "en",
      });
      note("onboarding users", { status: create.status, keys: Object.keys(create.json ?? {}) });
      if (create.status === 200 && create.json?.auth_code) {
        const tokenRes = await haToken(haBase, create.json.auth_code);
        note("auth token", { status: tokenRes.status, has: Boolean(tokenRes.json?.access_token) });
        token = tokenRes.json?.access_token;
      }
    }
    if (!token) {
      // Already onboarded from a previous run — login.
      const flow = await haJson(haBase, "POST", "/auth/login_flow", null, {
        client_id: `${haBase}/`,
        handler: ["homeassistant", null],
        redirect_uri: `${haBase}/?auth_callback=1`,
      });
      note("login_flow", { status: flow.status, flow_id: flow.json?.flow_id });
      if (flow.json?.flow_id) {
        const done = await haJson(
          haBase,
          "POST",
          `/auth/login_flow/${flow.json.flow_id}`,
          null,
          {
            client_id: `${haBase}/`,
            username: "admin",
            password: "adminadmin",
          },
        );
        note("login_flow result", { status: done.status, keys: Object.keys(done.json ?? {}) });
        if (done.json?.result) {
          const tokenRes = await haToken(haBase, done.json.result);
          note("auth token", { status: tokenRes.status, has: Boolean(tokenRes.json?.access_token) });
          token = tokenRes.json?.access_token;
        }
      }
    }
  }
  if (!token) throw new Error("could not obtain Home Assistant access token");

  // Finish onboarding steps if needed (core config / integration).
  for (const p of [
    ["/api/onboarding/core_config", { client_id: `${haBase}/` }],
    ["/api/onboarding/integration", { client_id: `${haBase}/`, redirect_uri: `${haBase}/` }],
    ["/api/onboarding/analytics", {}],
  ]) {
    const r = await haJson(haBase, "POST", p[0], token, p[1]);
    note(`onboarding ${p[0]}`, { status: r.status });
  }

  // Wait until HA MQTT is actually connected (seen on the broker as user ha).
  {
    const start = Date.now();
    let connected = false;
    while (Date.now() - start < 60_000) {
      const logs = compose("logs mosquitto --tail 80");
      const text = `${logs.stdout || ""}\n${logs.stderr || ""}`;
      if (/u'ha'/.test(text) && /New client connected/.test(text)) {
        connected = true;
        break;
      }
      await sleep(1_000);
    }
    note("HA MQTT connected", { connected });
    if (!connected) {
      throw new Error("Home Assistant MQTT client did not connect to the broker");
    }
  }

  // Reload automations now that MQTT is up.
  await haJson(haBase, "POST", "/api/services/automation/reload", token, {});
  await sleep(2_000);

  // --- ACL: tonacle write is dropped (QoS0 PUBACK may still succeed) ---
  {
    const seen = await mqttOnce(
      { username: TONACLE_USER, password: TONACLE_PASS, clientId: "proof-sub-door" },
      (sub) =>
        new Promise((resolve) => {
          const got = [];
          sub.subscribe(TOPIC_DOOR, { qos: 0 }, async (err) => {
            if (err) throw err;
            sub.on("message", (t, p) => got.push({ t, p: p.toString() }));
            await mqttOnce(
              { username: TONACLE_USER, password: TONACLE_PASS, clientId: "proof-tonacle-pub" },
              (pub) =>
                new Promise((res, rej) =>
                  pub.publish(TOPIC_DOOR, "FROM_TONACLE", { qos: 0 }, (e) => (e ? rej(e) : res())),
                ),
            );
            await sleep(400);
            await mqttOnce(
              { username: HA_USER, password: HA_PASS, clientId: "proof-ha-pub" },
              (pub) =>
                new Promise((res, rej) =>
                  pub.publish(TOPIC_DOOR, "FROM_HA", { qos: 0 }, (e) => (e ? rej(e) : res())),
                ),
            );
            await sleep(400);
            resolve(got);
          });
        }),
    );
    evidence.aclDoorMessages = seen;
    evidence.tonaclePublishDenied = !seen.some((m) => m.p === "FROM_TONACLE");
    evidence.haPublishAllowed = seen.some((m) => m.p === "FROM_HA");
    note("ACL door subscriber", {
      tonaclePublishDenied: evidence.tonaclePublishDenied,
      haPublishAllowed: evidence.haPublishAllowed,
      seen,
    });
    if (!evidence.tonaclePublishDenied) {
      throw new Error("tonacle publish was delivered — ACL write deny failed");
    }
    if (!evidence.haPublishAllowed) {
      throw new Error("ha publish to allowed topic was not delivered");
    }
  }

  {
    const seen = await mqttOnce(
      { username: TONACLE_USER, password: TONACLE_PASS, clientId: "proof-sub-presence" },
      (sub) =>
        new Promise((resolve) => {
          const got = [];
          sub.subscribe(TOPIC_PRESENCE, { qos: 0 }, async (err) => {
            if (err) throw err;
            sub.on("message", (t, p) => got.push({ t, p: p.toString() }));
            await mqttOnce(
              { username: TONACLE_USER, password: TONACLE_PASS, clientId: "proof-tonacle-pub-presence" },
              (pub) =>
                new Promise((res, rej) =>
                  pub.publish(TOPIC_PRESENCE, "FROM_TONACLE", { qos: 0 }, (e) => (e ? rej(e) : res())),
                ),
            );
            await sleep(400);
            await mqttOnce(
              { username: HA_USER, password: HA_PASS, clientId: "proof-ha-pub-presence" },
              (pub) =>
                new Promise((res, rej) =>
                  pub.publish(TOPIC_PRESENCE, "FROM_HA", { qos: 0 }, (e) => (e ? rej(e) : res())),
                ),
            );
            await sleep(400);
            resolve(got);
          });
        }),
    );
    evidence.aclPresenceMessages = seen;
    evidence.tonaclePresencePublishDenied = !seen.some((m) => m.p === "FROM_TONACLE");
    evidence.haPresencePublishAllowed = seen.some((m) => m.p === "FROM_HA");
    note("ACL presence subscriber", {
      tonaclePresencePublishDenied: evidence.tonaclePresencePublishDenied,
      haPresencePublishAllowed: evidence.haPresencePublishAllowed,
      seen,
    });
    if (!evidence.tonaclePresencePublishDenied) {
      throw new Error("tonacle publish to presence was delivered — ACL write deny failed");
    }
    if (!evidence.haPresencePublishAllowed) {
      throw new Error("ha publish to presence topic was not delivered");
    }
  }

  // --- ACL: ha cannot publish other topics (probe subscriber) ---
  {
    const other = "tonacle/home/other_sensor";
    const seen = await mqttOnce(
      { username: "probe", password: PROBE_PASS, clientId: "proof-probe" },
      (sub) =>
        new Promise((resolve) => {
          const got = [];
          sub.subscribe(other, { qos: 0 }, async (err) => {
            if (err) throw err;
            sub.on("message", (t, p) => got.push({ t, p: p.toString() }));
            await mqttOnce(
              { username: HA_USER, password: HA_PASS, clientId: "proof-ha-other" },
              (pub) =>
                new Promise((res, rej) =>
                  pub.publish(other, "LEAK", { qos: 0 }, (e) => (e ? rej(e) : res())),
                ),
            );
            await sleep(500);
            resolve(got);
          });
        }),
    );
    evidence.haOtherTopicDenied = !seen.some((m) => m.p === "LEAK");
    evidence.haOtherTopicSeen = seen;
    note("ACL ha other topic", {
      denied: evidence.haOtherTopicDenied,
      seen,
    });
    if (!evidence.haOtherTopicDenied) {
      throw new Error("ha publish to other topic was delivered — ACL write deny failed");
    }
  }

  // Start tonacle serve
  const work = mkdtempSync(path.join(tmpdir(), "tonacle-ha-proof-"));
  const master = path.join(work, "master");
  writeFileSync(master, Buffer.from("dG9uYWNsZS1oYS1wcm9vZi1tYXN0ZXIta2V5LTMyYg==\n"), {
    mode: 0o600,
  });
  chmodSync(master, 0o600);
  const vaultDir = path.join(work, "vault");
  const ready = path.join(work, "ready.json");
  const mqttFile = path.join(work, "mqtt.json");
  // README: cp example → edit password → chmod 0600 (never keep the placeholder).
  {
    const src = path.join(DOC, "tonacle.mqtt.json");
    const cp = spawnSync(`cp ${JSON.stringify(src)} ${JSON.stringify(mqttFile)}`, {
      shell: "/bin/bash",
      encoding: "utf8",
    });
    if (cp.status !== 0) {
      throw new Error(`cp tonacle.mqtt.json failed: ${cp.stderr || cp.stdout}`);
    }
    const mqttCfg = JSON.parse(readFileSync(mqttFile, "utf8"));
    if (mqttCfg.broker.password === "CHANGE_ME_GENERATE_WITH_OPENSSL") {
      mqttCfg.broker.password = TONACLE_PASS;
    } else {
      throw new Error("example mqtt config must use CHANGE_ME_GENERATE_WITH_OPENSSL placeholder");
    }
    writeFileSync(mqttFile, `${JSON.stringify(mqttCfg, null, 2)}\n`);
    const mode = spawnSync(`chmod 0600 ${JSON.stringify(mqttFile)}`, {
      shell: "/bin/bash",
      encoding: "utf8",
    });
    if (mode.status !== 0) {
      throw new Error(`chmod 0600 mqtt config failed: ${mode.stderr || mode.stdout}`);
    }
  }

  serve = spawn(
    process.execPath,
    [
      BIN,
      "serve",
      "--data-dir",
      vaultDir,
      "--master-key-file",
      master,
      "--http-host",
      "127.0.0.1",
      "--http-port",
      "0",
      "--ready-file",
      ready,
      "--mqtt-config",
      mqttFile,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  serve.stderr.on("data", (c) => {
    stderr += c.toString();
  });
  const readyInfo = await (async () => {
    const start = Date.now();
    while (Date.now() - start < 20_000) {
      try {
        const j = JSON.parse(readFileSync(ready, "utf8"));
        if (j.baseUrl) return j;
      } catch {
        // not ready
      }
      await sleep(50);
    }
    throw new Error(`serve not ready: ${stderr}`);
  })();
  note("tonacle ready", readyInfo);
  await sleep(800);

  // --- Retain trap (mqtt_statestream behaviour) ---
  // Live subscribers receive retain=0; the retain bit is set on (re)subscribe.
  {
    await new Promise((resolve, reject) => {
      const c = mqtt.connect("mqtt://127.0.0.1:1883", {
        username: HA_USER,
        password: HA_PASS,
        reconnectPeriod: 0,
      });
      c.once("connect", () => {
        // Same as mqtt_statestream: qos 1, retain true, raw state payload.
        c.publish(TOPIC_DOOR, "on", { qos: 1, retain: true }, (err) => {
          c.end(true);
          if (err) reject(err);
          else resolve();
        });
      });
      c.once("error", reject);
    });
    await sleep(400);
    serve.kill("SIGTERM");
    await new Promise((resolve) => {
      if (serve.exitCode !== null) {
        resolve();
        return;
      }
      serve.once("exit", resolve);
      setTimeout(resolve, 5_000);
    });
    if (existsSync(ready)) rmSync(ready);
    serve = spawn(
      process.execPath,
      [
        BIN,
        "serve",
        "--data-dir",
        vaultDir,
        "--master-key-file",
        master,
        "--http-host",
        "127.0.0.1",
        "--http-port",
        "0",
        "--ready-file",
        ready,
        "--mqtt-config",
        mqttFile,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    serve.stderr.on("data", (c) => {
      stderr += c.toString();
    });
    const readyInfo2 = await (async () => {
      const start = Date.now();
      while (Date.now() - start < 20_000) {
        try {
          const j = JSON.parse(readFileSync(ready, "utf8"));
          if (j.baseUrl) return j;
        } catch {
          // not ready
        }
        await sleep(50);
      }
      throw new Error(`serve restart not ready: ${stderr}`);
    })();
    note("tonacle restarted for retain replay", readyInfo2);
    await sleep(900);
    const audit = JSON.parse(
      admin(vaultDir, master, ["admin", "verify-audit", "--json"]),
    );
    const ids = (audit.entries ?? []).map((e) => e.token_id);
    evidence.retainedRejected = ids.includes("mqtt:reject:retained:sub:door");
    note("retain trap", { retainedRejected: evidence.retainedRejected, ids });
    if (!evidence.retainedRejected) {
      throw new Error("expected mqtt:reject:retained after resubscribe");
    }
    // Clear retained message so later HA publishes are clean.
    await new Promise((resolve, reject) => {
      const c = mqtt.connect("mqtt://127.0.0.1:1883", {
        username: HA_USER,
        password: HA_PASS,
        reconnectPeriod: 0,
      });
      c.once("connect", () => {
        c.publish(TOPIC_DOOR, "", { qos: 0, retain: true }, (err) => {
          c.end(true);
          if (err) reject(err);
          else resolve();
        });
      });
      c.once("error", reject);
    });
  }

  // --- HA state changes for door + presence ---
  {
    const door1 = await haJson(haBase, "POST", "/api/states/binary_sensor.front_door", token, {
      state: "on",
      attributes: { device_class: "door", friendly_name: "Front Door" },
    });
    note("HA set door on", { status: door1.status, state: door1.json?.state });
    await sleep(1_200);
    const door2 = await haJson(haBase, "POST", "/api/states/binary_sensor.front_door", token, {
      state: "off",
      attributes: { device_class: "door", friendly_name: "Front Door" },
    });
    note("HA set door off", { status: door2.status, state: door2.json?.state });
    await sleep(800);

    const person1 = await haJson(haBase, "POST", "/api/states/person.alice", token, {
      state: "home",
      attributes: { friendly_name: "Alice", id: "alice", editable: true, source: "" },
    });
    note("HA set person home", { status: person1.status, state: person1.json?.state });
    await sleep(800);
    const person2 = await haJson(haBase, "POST", "/api/states/person.alice", token, {
      state: "not_home",
      attributes: { friendly_name: "Alice", id: "alice", editable: true, source: "" },
    });
    note("HA set person not_home", { status: person2.status, state: person2.json?.state });
    await sleep(1_500);
  }

  // --- Non-listed entity must not land in vault ---
  {
    const before = JSON.parse(
      admin(vaultDir, master, ["admin", "verify-audit", "--json"]),
    );
    const beforeIds = (before.entries ?? []).map((e) => e.token_id);
    const light = await haJson(haBase, "POST", "/api/states/light.kitchen", token, {
      state: "on",
      attributes: { friendly_name: "Kitchen", supported_color_modes: ["onoff"], color_mode: "onoff" },
    });
    note("HA set light.kitchen (non-listed)", { status: light.status, state: light.json?.state });
    await sleep(1_500);
    // Also try a direct HA ACL-blocked publish path is already proven; here we
    // assert no new mqtt:allow for an undeclared series.
    const after = JSON.parse(
      admin(vaultDir, master, ["admin", "verify-audit", "--json"]),
    );
    const afterIds = (after.entries ?? []).map((e) => e.token_id);
    const newAllows = afterIds.filter(
      (id) => id.startsWith("mqtt:allow:") && !beforeIds.includes(id),
    );
    // allows for door/presence may have been added earlier; filter kitchen-ish.
    evidence.nonListedNoNewUnexpectedAllow = !afterIds.some((id) =>
      /kitchen|light/i.test(id),
    );
    evidence.newAllowsAfterKitchen = newAllows;
    note("non-listed entity", {
      nonListedNoNewUnexpectedAllow: evidence.nonListedNoNewUnexpectedAllow,
      newAllows,
    });
    if (!evidence.nonListedNoNewUnexpectedAllow) {
      throw new Error("kitchen light leaked into mqtt audit ids");
    }
  }

  const auditAfterHa = JSON.parse(
    admin(vaultDir, master, ["admin", "verify-audit", "--json"]),
  );
  const tokenIds = (auditAfterHa.entries ?? []).map((e) => e.token_id);
  evidence.hasAllowDoor = tokenIds.includes("mqtt:allow:sub:door");
  evidence.hasAllowPresence = tokenIds.includes("mqtt:allow:sub:presence");
  note("HA imports audited", {
    hasAllowDoor: evidence.hasAllowDoor,
    hasAllowPresence: evidence.hasAllowPresence,
    tokenIds,
  });
  if (!evidence.hasAllowDoor || !evidence.hasAllowPresence) {
    const logs = docker("compose -f " + JSON.stringify(COMPOSE) + " logs homeassistant --tail 120");
    evidence.haLogs = (logs.stdout || "").slice(-6000);
    throw new Error("HA automations did not import door/presence — no fallback publish");
  }

  // --- MCP weekly counts (closed ISO week; reception-time HA points are current week) ---
  {
    const { openVault } = await import(path.join(REPO, "dist/src/vault/vault.js"));
    const { freshRequestId } = await import(path.join(REPO, "dist/src/vault/vault.js"));
    // Close serve flock first? openVault on same data-dir while serve holds flock fails.
    // Use admin path: stop serve briefly? Better seed via a second temporary vault
    // is wrong. Seed through MQTT cannot backdate. Use product ingestMqttState on a
    // cloned... Actually: kill serve, openVault, seed past week, restart serve for MCP.
    serve.kill("SIGTERM");
    await new Promise((resolve) => {
      if (serve.exitCode !== null) {
        resolve();
        return;
      }
      serve.once("exit", resolve);
      setTimeout(resolve, 5_000);
    });

    const vault = openVault(vaultDir, Buffer.from(readFileSync(master, "utf8").trim(), "utf8"));
    const doorSub = {
      kind: "state",
      id: "door",
      topic: TOPIC_DOOR,
      domain: "home",
      state: "front_door",
      values: ["on", "off"],
      sensitivity: "internal",
      source: "homeassistant",
    };
    // B1: each present value must reach the stride (5), else the week is omitted.
    for (let i = 0; i < 5; i++) {
      await vault.ingestMqttState(doorSub, `2024-11-0${4 + i}T08:00:00.000Z`, "on");
      await vault.ingestMqttState(doorSub, `2024-11-0${4 + i}T09:00:00.000Z`, "off");
    }
    const minted = vault.tokens.mintMcp({
      domains: ["home"],
      kinds: ["state"],
      allowed_fields: ["value"],
      mode: "aggregate_only",
      min_bucket_size: 5,
      max_sensitivity: "internal",
      granularity: "week",
      allowed_metrics: ["front_door"],
      not_before: "1969-12-29T00:00:00.000Z",
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const requestId = freshRequestId();
    const verified = await vault.tokens.verifyMcpToken(minted.token, new Date(), requestId);
    const result = await vault.aggregate.aggregate({
      requestId,
      verified,
      db: vault.store.handle("home"),
      metric: "front_door",
      min_bucket_size: 5,
    });
    evidence.mcpWeeklyCounts = result;
    note("MCP weekly counts", { result });
    vault.close();

    if (
      !Array.isArray(result) ||
      !result.some((r) => r.bucket === "2024-W45" && r.value === "on" && r.count === 5) ||
      !result.some((r) => r.bucket === "2024-W45" && r.value === "off" && r.count === 5)
    ) {
      throw new Error(`unexpected MCP weekly payload: ${JSON.stringify(result)}`);
    }
    evidence.mcpToken = minted.token.slice(0, 12) + "…";
  }

  evidence.stderrTail = stderr.trim().slice(-1500);
  evidence.ok = true;
  console.log(JSON.stringify(evidence, null, 2));
}

main()
  .catch((err) => {
    evidence.ok = false;
    evidence.error = String(err?.stack || err);
    console.error(evidence.error);
    console.log(JSON.stringify(evidence, null, 2));
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      serve?.kill("SIGTERM");
    } catch {
      // already stopped
    }
    // leave containers up for inspection unless PROOF_CLEAN=1
    if (process.env.PROOF_CLEAN === "1") {
      compose("down -v", { stdio: "ignore" });
    }
  });
