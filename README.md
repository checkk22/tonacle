# tonacle

> **Avertissement :** prototype de démonstration. Ne pas y stocker de vraies données personnelles.

Coffre de données personnelles souverain et local-first (AGPL-3.0-only).

- **Tranche 1** : binaire `tonacle` (`serve` / `admin`), ingestion HTTP, import CSV et import Apple Health, passerelle MCP Streamable HTTP en lecture agrégée (globale ou hebdomadaire), jetons hachés dans `control.db`, audit chaîné HMAC, révocation.
- **Tranche 2** : pont MQTT d’ingestion (`serve --mqtt-config`), client vers un broker externe, métriques et états fermés, même chemin de stockage que l’import CSV (`import_keys` + audit dans la même transaction).
- Harnais boîte noire (scénarios A–G) + matrice de mutants.

### Pont MQTT — modèle de confiance

`serve --mqtt-config <fichier>` charge une config JSON en ouvrant le chemin avec `O_NOFOLLOW|O_NONBLOCK` (ELOOP → lien symbolique refusé ; EACCES → fichier illisible), puis `fstat` sur le descripteur ouvert : fichier régulier uniquement (`S_ISREG`, une FIFO est refusée), mode `0600` (groupe/autres refusés), propriétaire = utilisateur courant. `O_NOFOLLOW` ne protège que le dernier élément du chemin (un symlink plus haut dans le chemin est toujours suivi). Le broker est externe : le coffre s’abonne uniquement aux topics déclarés (jamais `#`), en QoS 0. Les identifiants vont dans `broker.username` / `broker.password` (pas dans `broker.url`) ; hors loopback, `mqtts://` est obligatoire, avec `broker.ca` optionnel (PEM) lu une seule fois au démarrage sous les mêmes contrôles de chemin (`O_NOFOLLOW`, `S_ISREG`, `0600`/owner) pour une CA privée / certificat auto-signé en LAN.

Chaque souscription déclare `kind: "metric" | "state"` et un `domain` parmi `health`, `finance`, `home`, `docs` (union discriminée, schéma `.strict()`). Une métrique attend une valeur numérique : soit `{ "value": 72.5 }`, soit un champ JSON extrait par un chemin simple (`"field": "sensors.hr"`, sans expression). Un état déclare une liste fermée `values` (au plus 64 noms, même grammaire que les métriques) ; une valeur hors liste est rejetée et auditée (`mqtt:reject:unknown_state:sub:<id>`) sans stocker la chaîne brute. Les noms de métrique, de série et les valeurs d’état refusent `prototype` et tout nom propre de `Object.prototype`, via le même prédicat. `occurred_at` est l’heure de réception, pour les métriques comme pour les états. Une rafale dans la même milliseconde reçoit des instants distincts (horloge de réception avancée de 1 ms) pour respecter `UNIQUE (source, metric, occurred_at)`. Le pont s’abonne en QoS 0 : des pertes sont possibles. Tonacle ne publie jamais sur le broker et n’actionne aucun appareil.

Pour un état, MCP n’expose que des comptes par valeur et par semaine ISO UTC close (`value` / `count` / `bucket`), soumis à `min_bucket_size`, `not_before`, `not_after`, fenêtre glissante et `aggregate_only`. La séquence brute et les horodatages ne sortent jamais. Un jeton d’état se mint avec `"kinds":["state"]`, `"granularity":"week"` et `"allowed_fields":["value"]`.

Un état rare (alarme, absence courte) fait disparaître toute sa semaine.  
Ce qui est garanti : ni le nombre ni l'heure de l'état rare ne sortent.  
Ce qui n'est pas garanti : sur un capteur à cadence fixe, une semaine masquée signale qu'un état rare s'est produit — ne jamais écrire qu'une absence est invisible.  
Pour plus de semaines visibles : baisser `min_bucket_size` en connaissance de cause, ou se limiter aux métriques.

Confiance : la seule barrière est l’ACL d’écriture par topic côté broker. Tout client MQTT autorisé à publier sur un topic déclaré peut usurper le champ `source` d’une souscription. Le premier point écrit sur une clé `(source, métrique, instant)` l’occupe, que l’écriture vienne de `/ingest`, MQTT, CSV ou Apple Health ; un second écrit identique est ignoré, un écart de valeur ou de sensibilité est refusé. Les messages `retain` sont rejetés et audités. L’audit référence l’`id` de souscription, jamais le topic brut. Un rejet `retain` ou un dépassement de plafond écrit au plus une ligne stderr par raison et par fenêtre toutes souscriptions confondues, plus une ligne de résumé (`topic` échappé via JSON puis `\u2028`/`\u2029`, `reason`, `id`, `+N supprimés`). La fenêtre globale de ces lignes stderr vaut `max(60000, fenêtres des souscriptions)` : elle ne suit pas un `window_ms: 1000` de souscription (plancher 60 s, ou plus si une souscription déclare une fenêtre plus longue). Les topics refusés incluent aussi les séparateurs de ligne/paragraphe Unicode (`\p{Zl}` / `\p{Zp}`, U+2028 / U+2029), en plus de `\p{Cc}` / `\p{Cf}`.

Le budget de conflits `(domaine, source)` s’applique aussi à MQTT : pendant le blocage, les messages de cette source sont rejetés (`conflict_blocked`), comptés, et limités sur stderr. Le premier 429 de chaque fenêtre est audité. Un 429 porte `Retry-After` (secondes jusqu’à la fin de fenêtre). Au déclenchement du blocage, une ligne stderr indique le domaine, la source et la fin de fenêtre en ISO UTC.

Exemple de config (porte + présence, plus une métrique ESP32) :

```json
{
  "broker": {
    "url": "mqtt://127.0.0.1:1883",
    "username": "tonacle",
    "password": "change-me"
  },
  "subscriptions": [
    {
      "kind": "state",
      "id": "door",
      "topic": "home/front_door",
      "domain": "home",
      "state": "front_door",
      "values": ["open", "closed"],
      "sensitivity": "internal",
      "source": "esp32-door"
    },
    {
      "kind": "state",
      "id": "presence",
      "topic": "home/hall/presence",
      "domain": "home",
      "state": "hall_presence",
      "values": ["present", "absent"],
      "sensitivity": "internal",
      "source": "esp32-pir"
    },
    {
      "kind": "metric",
      "id": "temp",
      "topic": "home/hall/temp",
      "domain": "home",
      "metric": "hall_temp",
      "field": "sensors.temp",
      "sensitivity": "internal",
      "source": "esp32-robot"
    }
  ]
}
```

Publication depuis un ESP32 ou un robot DIY (lecture seule côté tonacle) :

```cpp
// Arduino / ESP32 — publier, jamais s'abonner aux commandes tonacle (il n'y en a pas).
mqtt.publish("home/front_door", "{\"value\":\"open\"}");
mqtt.publish("home/hall/presence", "{\"value\":\"present\"}");
mqtt.publish("home/hall/temp", "{\"sensors\":{\"temp\":21.5}}");
```

### Home Assistant (porte + présence)

Exemple prêt à copier sous [`docs/home-assistant-mqtt/`](docs/home-assistant-mqtt/) : Mosquitto avec ACL (utilisateur `ha` en écriture seule sur deux topics exacts ; utilisateur `tonacle` en lecture seule), automatisations `mqtt.publish` (`retain: false`, payload `{"value":…}`) pour une porte et une présence (exemples `binary_sensor.front_door` / `person.alice` à remplacer), plus la config MQTT tonacle `kind: "state"` (copier le JSON, `chmod 0600`, générer les mots de passe — jamais garder les placeholders). Le compose publie le broker en `127.0.0.1:1883` ; hors machine locale, `mqtts://` et `broker.ca` sont obligatoires.

`mqtt_statestream` publie en **retain** (codé en dur dans le core HA) : tonacle rejette ces messages. Si vous citez Statestream, limitez-le avec `include.entities` listant uniquement vos entités — jamais un domaine entier. Voir le README du dossier pour l’ACL, les YAML et le script de preuve conteneur.

## Installation

### Docker (recommandé pour l’auto-hébergement)

Une commande après la clé maître. L’image n’est **pas** publiée sur un registre par ce dépôt : elle se construit localement.

```bash
mkdir -p secrets && chmod 0700 secrets
(umask 077; head -c 32 /dev/urandom | base64 > secrets/master.key)
# UID 10001 ne doit pas déjà exister sur l’hôte (réservé à l’image).
# Ne donnez jamais cet uid au compte du client IA.
getent passwd 10001 >/dev/null && {
  echo "uid 10001 already taken on this host — refuse colliding with the image USER" >&2
  exit 1
}
# Compose monte le fichier tel quel : UID 10001 doit pouvoir le lire.
sudo chown 10001:10001 secrets/master.key && sudo chmod 0400 secrets/master.key
docker compose up --build -d
```

- Image `USER 10001` dès le premier processus (pas de root / `setpriv` dans l’entrypoint). Volume nommé monté sur `/data` : le dossier est créé dans l’image en `0700` / `10001:10001`, pour que le volume hérite de ces droits.
- Répertoire hôte `secrets/` en mode `0700`. Avant `chown 10001`, vérifier `getent passwd 10001` vide ; ne jamais attribuer l’uid `10001` au compte du client IA.
- Clé maître via secret Docker (`secrets/master.key` → `/run/secrets/master_key`), lue avec `--master-key-file` (`O_NOFOLLOW` + fichier régulier mode `0400`/`0600`) — **jamais** en variable d’environnement. Sur l’hôte : `sudo chown 10001:10001 <clé> && sudo chmod 0400`.
- Port publié sur `127.0.0.1:8787` uniquement (v0.1 : loopback hôte seulement ; l’accès LAN viendra plus tard derrière un reverse proxy TLS). Dans le conteneur : `--http-bind 0.0.0.0 --public-port 8787 --container-bind-any` (CMD de l’image) ; détection conteneur via `/.dockerenv` ou `/run/.containerenv` (fichier régulier appartenant à root) — pas de variable d’environnement. Allowlist Host/Origin exacte `127.0.0.1:8787` / `localhost:8787`. Hors conteneur, `0.0.0.0` est refusé (une variable d’environnement ne suffit pas) ; `::` est toujours refusé.
- Conteneur `read_only`, `cap_drop: [ALL]` (aucune `cap_add`), `no-new-privileges`.
- Isolation du client IA : voir [docs/isoler-coffre-client-ia.md](docs/isoler-coffre-client-ia.md). Branchement Cursor / Claude Desktop : [docs/clients-ia.md](docs/clients-ia.md) (`npm run docker:prove-mcp`).

Admin (jetons, audit) pendant que `serve` tourne — l’UID par défaut est déjà `10001` :

```bash
docker compose exec -T tonacle node dist/src/cli.js admin mint-ingest-token \
  --data-dir /data --master-key-file /run/secrets/master_key \
  --domain health --source montre
```

**Sauvegarde :** copier le volume `/data` **et** la clé maître, et les conserver **séparément**. Sans la clé, le volume est illisible ; la clé seule ne contient pas les données.

Arrêt : `docker compose down` (ajoutez `-v` seulement si vous voulez effacer le volume).

### Depuis les sources

```bash
npm ci
npm run build
npm run verify   # gate complète (typecheck, lint, unit, harnais, mutants)
```

## Essayer le coffre

Les commandes ci-dessous utilisent `curl` et `jq`.

```bash
npm run build
tonacle() { node dist/src/cli.js "$@"; }
D=$(mktemp -d)
(umask 077; head -c 32 /dev/urandom | base64 > "$D/master")
V=(--data-dir "$D/vault" --master-key-file "$D/master")

node dist/src/cli.js serve "${V[@]}" --http-port 8787 &
PID=$!
URL=http://127.0.0.1:8787; sleep 1

# Ingestion de cinq mesures
INGEST=$(tonacle admin mint-ingest-token "${V[@]}" --domain health --source montre | jq -r .token)
for hr in 60 70 80 90 100; do
  curl -s "$URL/ingest" -H "Authorization: Bearer $INGEST" -H 'Content-Type: application/json' \
    -d "{\"domain\":\"health\",\"source\":\"montre\",\"sensitivity\":\"secret\",\"occurred_at\":\"2026-01-01T00:00:00Z\",\"metrics\":{\"heart_rate\":$hr}}"; echo
done

# Jeton MCP valable une heure (max_sensitivity, granularity, allowed_metrics, not_before obligatoires)
jq -n '{domains:["health"],kinds:["metric"],allowed_fields:["value"],mode:"aggregate_only",
        min_bucket_size:5,max_sensitivity:"secret",granularity:"all",
        allowed_metrics:["heart_rate"],not_before:"1969-12-29T00:00:00Z",
        expires_at:(now+3600|todate)}' > "$D/policy.json"
MCP=$(tonacle admin mint-mcp-token "${V[@]}" --policy-file "$D/policy.json")

# Lecture agrégée (count / avg / bucket — pas de min/max)
mcp() {
  curl -s "$URL/mcp" -H "Authorization: Bearer $(jq -r .token <<<"$MCP")" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":{\"metric\":\"heart_rate\"}}}"
}
mcp health_aggregate; echo
mcp finance_aggregate; echo   # refus opaque

# Révocation puis vérification de l'audit
tonacle admin revoke-token "${V[@]}" --token-id "$(jq -r .token_id <<<"$MCP")"
mcp health_aggregate; echo   # refus opaque
tonacle admin verify-audit "${V[@]}"
kill "$PID"
```

La clé maître se transmet par `--master-key-file` (mode `0400` ou `0600`), `--master-key-fd` ou `--master-key-stdin`. Les jetons d'ingestion expirent après 30 jours, sauf si `--expires-at` est fourni.

## Importer un CSV et suivre une tendance

`examples/heart-rate-weeks.csv` contient des mesures fictives sur quatre semaines. Reprenez la fonction `tonacle` et les variables `D` et `V` ci-dessus.

```bash
node dist/src/cli.js serve "${V[@]}" --http-port 8787 &
PID=$!; sleep 1

# L'import fonctionne pendant que serve tourne ; le relancer n'ajoute rien.
IMPORT=(admin import-csv "${V[@]}" --domain health --source export-montre
        --sensitivity secret --file examples/heart-rate-weeks.csv)
tonacle "${IMPORT[@]}"   # {"imported":17,"skipped":0,"excluded_frozen":0}
tonacle "${IMPORT[@]}"   # {"imported":0,"skipped":17,"excluded_frozen":0}

jq -n '{domains:["health"],kinds:["metric"],allowed_fields:["value"],mode:"aggregate_only",
        min_bucket_size:5,max_sensitivity:"secret",granularity:"week",
        allowed_metrics:["heart_rate"],not_before:"1969-12-29T00:00:00Z",
        expires_at:(now+3600|todate)}' > "$D/week.json"
MCP=$(tonacle admin mint-mcp-token "${V[@]}" --policy-file "$D/week.json")
mcp health_aggregate | jq -c '.result.structuredContent.buckets[]'
# {"count":5,"avg":69.2,"bucket":"2024-W45"}
# {"count":5,"avg":84,"bucket":"2024-W46"}
# {"count":5,"avg":80,"bucket":"2024-W47"}   (2024-W48, avec 2 points, est omise)
kill "$PID"
```

Le fichier commence par l'en-tête exact `occurred_at,metric,value`, sans guillemets. L'horodatage est au format ISO-8601 avec fuseau, précis au plus à la milliseconde. Le nom de métrique compte au plus 64 caractères parmi `A-Z a-z 0-9 _ . : -`. Un fichier est limité à 1 Mio et 10 000 lignes. Le domaine, la source et la sensibilité viennent des options, et le plancher de sensibilité s'applique.

Une seule ligne invalide annule tout l'import. Un point déjà écrit avec la même clé `(source, metric, occurred_at)`, la même valeur et la même sensibilité effective est ignoré ; tout autre écart (valeur ou sensibilité) fait échouer l'import, sans modifier le point en place. Le premier écrivain occupe la clé, y compris `/ingest` et MQTT. Chaque tentative est inscrite dans l'audit sous l'identifiant `admin:import-csv`.

`/ingest` applique la même validation d'horodatage que l'import, refuse les noms de métrique hors grammaire, stocke la forme UTC, et occupe `import_keys` comme les imports. La source du jeton et celle du corps sont normalisées (NFKC, trim, minuscules) avant la construction de la clé d'import et du budget `(domaine, source)`. La clé d'import est construite côté serveur à partir du domaine et de la source canonique du jeton (plus métrique et `occurred_at`) — jamais à partir d'une source fournie seule par le client. La source `apple-health` et ses formes `apple_health`, `apple.health` et `applehealth` sont refusées avant cette construction. Un même point renvoyé ensuite par MQTT (ou l'inverse) compte une fois. Un conflit de données (même clé, valeur ou sensibilité différente) refuse tout le lot : HTTP 409 avec `{"error":"CONFLICT","index":…,"metric":…}` (jamais la valeur stockée), audit `deny` sous `ingest:conflict:<token_id>`, aucune ligne écrite. Les refus de droits restent un 403 `PERMISSION_DENIED` opaque. Comme MQTT, un lot dont toutes les entrées sont des doublons identiques ne génère aucune nouvelle entrée d'audit `allow` (HTTP 200) ; un lot mixte n'audite que lorsqu'au moins un point nouveau est stocké. Le budget anti-oracle compte, pour `(domaine, source)` (partagé par tous les jetons de cette source), chaque entrée d'un lot **rejeté** qui tombe sur une clé déjà existante — y compris les doublons de même valeur qui précèdent le conflit dans le lot ; un lot accepté (y compris un rejeu de doublons sans conflit) ne compte pas. Au-delà de 10 touches sur une heure glissante, toute écriture de cette `(domaine, source)` reçoit 429 jusqu'à la fin de la fenêtre (y compris un lot sans conflit), avec l'en-tête `Retry-After` ; le premier 429 de chaque fenêtre est audité (`ingest:conflict_rate_limited:<domaine>:<source>:n=…`). Le même blocage rejette les messages MQTT de cette source. Ce compteur est en mémoire : un redémarrage de `serve` le remet à zéro. Un jeton ingest peut donc confirmer par égalité (200 vs 409) la valeur des points de sa propre source, borné par cette limite ; une clé d'une autre source ne produit pas de 409. L'import indique aussi `excluded_frozen` : points nouvellement stockés exclus pour au moins une politique (la semaine ISO est déjà figée sous une clé). Un jeton qui n'a pas encore gelé cette semaine peut encore les publier.

## Importer un export Apple Health (démo montre → agrégat → Claude)

Même coffre que ci-dessus (`D`, `V`, `tonacle`, `serve` sur le port 8787). Placez un `export.xml` (ou `export.zip` contenant `export.xml`) — jamais de vraies données dans les exemples du dépôt.

```bash
node dist/src/cli.js serve "${V[@]}" --http-port 8787 &
PID=$!; sleep 1

# Streaming XML → transaction SQL préparée une fois (pas de tableaux intermédiaires).
# DTD interne iOS (ELEMENT/ATTLIST) accepté ; ENTITY/SYSTEM/PUBLIC refusés.
tonacle admin import-apple-health "${V[@]}" "$D/export.xml"
# {"read":N,"imported":N,"duplicates":0,...,"excluded_days":{...}}
tonacle admin import-apple-health "${V[@]}" "$D/export.xml"  # idempotent
# Export plus ancien, volontairement : --allow-older-export (n'écrase jamais un point brut)

# Jeton MCP : une seule métrique, semaines figées — idéal pour un agent en lecture seule.
# not_before doit être un lundi 00:00:00.000 UTC (ici le lundi de 2024-W45).
jq -n '{domains:["health"],kinds:["metric"],allowed_fields:["value"],mode:"aggregate_only",
        min_bucket_size:5,max_sensitivity:"secret",granularity:"week",
        allowed_metrics:["heart_rate"],not_before:"2024-11-04T00:00:00.000Z",
        expires_at:(now+3600|todate)}' > "$D/watch.json"
MCP=$(tonacle admin mint-mcp-token "${V[@]}" --policy-file "$D/watch.json")
mcp() {
  curl -s "$URL/mcp" -H "Authorization: Bearer $(jq -r .token <<<"$MCP")" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":{\"metric\":\"$2\"}}}"
}
mcp health_aggregate heart_rate | jq -c '.result.structuredContent.buckets[]'
mcp health_aggregate steps      # refus opaque (hors allowlist)
tonacle admin verify-audit "${V[@]}"
kill "$PID"
```

Correspondance fermée (extrait) : `HeartRate` → `heart_rate` (count/min), `RestingHeartRate` → `resting_heart_rate`, `StepCount` → `steps`, `BodyMass` → `body_mass` (kg ; lb/g convertis), `HeartRateVariabilitySDNN` → `hrv_sdnn` (ms), `ActiveEnergyBurned` → `active_energy` (kcal), `VO2Max` → `vo2_max` (`ml/kg*min`), sommeil endormi → `sleep_minutes`. Types et unités inconnus : ignorés et comptés par type (`Map`, ≤256 clés + `__other__`). Valeurs : grammaire décimale stricte, borne absolue, négatifs refusés hors table. Dates : `startDate` Apple (`yyyy-MM-dd HH:mm:ss ±HHmm`) → UTC.

Les métriques cumulatives (`steps`, `sleep_minutes`, `active_energy`) sont **sommées par jour local** après dédoublonnage des sources (Apple Watch, sinon toute source non-téléphone telle que Garmin/Oura/Whoop en prenant celle qui a le plus d’échantillons, sinon iPhone). Le sommeil est attribué au jour local du réveil. Un point dérivé est horodaté à **midi UTC** de ce jour local, pour que la semaine ISO suive le jour local. Seuls les jours **clos** sont publiés : jour local strictement avant `min(ExportDate, aujourd’hui UTC)` ; `ExportDate` est obligatoire, unique, avec un décalage dans ±14:00, et pas plus tard que maintenant + 5 min (refus + audit) ; le dernier jour avant `ExportDate` n’est clos que si `ExportDate` est postérieure à la fin de ce jour dans le fuseau de l’enregistrement. La source `apple-health` est réservée (CSV, `/ingest`, MQTT) après normalisation NFKC / trim / minuscules, y compris les formes `apple_health`, `apple.health` et `applehealth` ; un nom de source hors `[a-z0-9._-]` est refusé. À l’ouverture, un coffre dont un jeton ou une ligne porte une source non canonique est refusé : coffre créé avant la normalisation des sources, à recréer. Les métriques ponctuelles restent un point par échantillon de la source gagnante. Le regroupement est `(métrique, jour, source)` — pas de liste de records. Réimport idempotent ; un export plus récent avec la même valeur avance `export_at` ; seuls les totaux journaliers origin-tagués encore non gelés peuvent être remplacés par un `ExportDate` plus récent (`replaced`, audit `replaced=N` dans la transaction) ; un export plus ancien ou égal est ignoré (`stale_export_skipped`) sauf `--allow-older-export` (audit `allow-older-export:forced=N`) ; un point brut n’est jamais écrasé (`manual_point_kept`). Le résumé `excluded_days` compte les jours écartés par raison. `partial_day_excluded` compte des jours distincts. Bornes : fichier ≤ 2 GiB, ≤ 1 000 000 records **retenus**. Zip : uniquement `export.xml` ou `apple_health_export/export.xml`. DTD interne HealthData iOS accepté ; ENTITY / SYSTEM / PUBLIC / `%` refusés. Audit : `admin:import-apple-health`.

## Permissions des jetons MCP

La politique fixe la granularité, la liste `allowed_metrics`, et un début absolu `not_before` qui doit être un lundi à `00:00:00.000` UTC. Une borne exclusive optionnelle `not_after` suit la même règle (lundi UTC) et doit être strictement postérieure à `not_before` : aucun point avec `ts >= not_after` n'est visible. Une borne en milieu de semaine est refusée à la création (elle permettrait d'isoler des jours sous le palier). L'appelant ne choisit que `metric`.

Fenêtre glissante : variante typée distincte `window: { kind: "sliding_weeks", weeks: N }` avec `1 ≤ N ≤ 52`, acceptée **uniquement** en granularité `week` (refusée par le type et à la validation en `all` : deux lectures `all` à une semaine d'écart permettraient de retrouver chaque semaine par différence). La fenêtre ne couvre que des semaines closes, exclusive de `not_after` (ou du lundi de la semaine ISO courante si `not_after` est omis) ; `not_before` reste le plancher absolu.

`expires_at` est plafonné à **90 jours maximum, renouvelable avec `rotate-token`** (mint et rotation refusent au-delà, même avec `--allow-widen`). Il est vérifié à chaque requête : une lecture après expiration donne le refus opaque `PERMISSION_DENIED` et une entrée d'audit `deny`. Au premier refus d'expiration d'un jeton dans un processus `serve`, stderr reçoit exactement une ligne `jeton <id> expiré le <date UTC> ; relancer avec rotate-token` (`<id>` est l'identifiant du jeton, jamais le secret ; la commande est citée entre accents graves sur la sortie réelle). Les refus suivants du même jeton restent opaques et n'ajoutent pas de ligne. Chaque mint enregistre un `issued_at` serveur immuable dans `control.db` (pas un champ de politique). `tonacle admin rotate-token --token-id … --policy-file …` crée le nouveau jeton et révoque l'ancien dans la même transaction `control.db`, avec une seule entrée d'audit `admin:rotate-token:{"from":…,"to":…}` ; un jeton déjà révoqué est refusé, un jeton expiré peut être renouvelé. Toute politique plus large (domaine, métrique, champ, sensibilité, granularité `all`→`week`, fenêtre, `min_bucket_size` abaissé, ou `expires_at` au-delà de `now + (expires_at − issued_at)` du jeton précédent) est refusée, sauf `--allow-widen`. Avec cette option, stderr reçoit **avant** le nouveau jeton une ligne `rotate-token widen: {…}` dont le JSON est produit par la même fonction typée que le refus ; l'audit n'ajoute `"allow_widen":true` et le détail `widen` que lorsque le diff est non vide. Le successeur a son propre `issued_at` serveur : la durée d'origine ne peut pas croître d'une rotation à l'autre.

```bash
# Janvier → mars 2025 (bornes absolues, semaines closes)
jq -n '{domains:["health"],kinds:["metric"],allowed_fields:["value"],mode:"aggregate_only",
        min_bucket_size:5,max_sensitivity:"secret",granularity:"week",
        allowed_metrics:["heart_rate"],
        not_before:"2024-12-30T00:00:00.000Z",not_after:"2025-03-31T00:00:00.000Z",
        expires_at:(now+3600|todate)}' > "$D/jan-mar.json"
tonacle admin mint-mcp-token "${V[@]}" --policy-file "$D/jan-mar.json"

# 12 dernières semaines closes (fenêtre glissante)
jq -n '{domains:["health"],kinds:["metric"],allowed_fields:["value"],mode:"aggregate_only",
        min_bucket_size:5,max_sensitivity:"secret",granularity:"week",
        allowed_metrics:["heart_rate"],not_before:"1969-12-29T00:00:00.000Z",
        window:{kind:"sliding_weeks",weeks:12},expires_at:(now+3600|todate)}' > "$D/last12.json"
PREV=$(tonacle admin mint-mcp-token "${V[@]}" --policy-file "$D/last12.json")
tonacle admin rotate-token "${V[@]}" --token-id "$(jq -r .token_id <<<"$PREV")" --policy-file "$D/last12.json"
```

## Limites des agrégats

En mode `all`, l'agrégat porte sur les premiers points visibles (`ts >= not_before` et `ts < not_after` si présent), dans leur ordre d'insertion. Le palier vaut `min_bucket_size` arrondi au multiple de 5 supérieur, et la réponse ne change qu'à chaque palier complet.

En mode `week`, après filtrage de sensibilité, `not_before` / `not_after` et éventuelle fenêtre glissante, une semaine ISO UTC close qui atteint le seuil est publiée **en entier** (tous ses points visibles), puis figée sous la clé `(metric, semaine, max_sensitivity, min_bucket_size, not_before)`. Un point tardif n'y entre jamais. La réponse liste au plus les 52 dernières semaines publiables (ou `N` si `sliding_weeks`) ; la semaine en cours, les semaines sous le seuil et celles dont la moyenne n'est pas finie sont omises ; l'absence de toute semaine donne un refus opaque.

Ces protections laissent plusieurs fuites possibles :

- **Premier écrivain sur une clé** : la clé `(source, metric, occurred_at)` est occupée par le premier point écrit, quelle que soit la voie (`/ingest`, MQTT, CSV, Apple Health). Un rejeu identique ne compte plus ; une valeur différente est refusée. La seule barrière MQTT reste l’ACL d’écriture par topic côté broker.
- **Suppression d'enregistrements** : un enregistrement supprimé (tombstone) ou dont la sensibilité est relevée décale les points suivants en mode `all`. En mode `week`, un tombstone après gel peut faire disparaître la semaine du parcours des points vivants alors que le snapshot existe encore (ou l'inverse selon le parcours) — le gel ne couvre pas encore la suppression.
- **Recoupement entre plusieurs jetons** : deux jetons aux `max_sensitivity` (ou `not_before` / `not_after` / palier) différents voient des ensembles distincts et des gels distincts. Ces recoupements sont acceptés : le produit n'empêche pas de détenir plusieurs jetons. Ne les confiez pas à un même lecteur. Des `not_after` décalés d'une semaine isolent au mieux une semaine close entière (jamais moins que le palier). Deux fenêtres glissantes de `N` différents, lues au même instant, isolent au plus `|N₁ − N₂|` semaines closes. Un jeton à bornes fixes et un jeton glissant se recoupent de la même façon : l'union des semaines publiées peut révéler une semaine présente dans un seul des deux, toujours au grain semaine et jamais sous le palier.
- **Deux jetons de granularités différentes** : un jeton donné ne voit que le total ou que les semaines. Un agent qui détient un jeton `all` et un jeton `week` peut retrancher les semaines du total et retrouver le nombre et la moyenne des points restants (semaine en cours, semaines sous le seuil, reliquats de palier), parfois un seul point.

## Audit et ancre

### Modèle de menace

L'ancre dans `control.db` protège contre un attaquant **sans** clé maître qui peut seulement supprimer, tronquer, remplacer ou remettre en arrière des fichiers du coffre. Elle **ne** protège **pas** l'historique contre quelqu'un qui a la clé maître et l'accès au disque : pour ça il faudrait un témoin externe (journal distant, horodatage indépendant, etc.). Une paire `audit.db` + `control.db` ancienne et cohérente reste une limite acceptée faute de tel témoin.

### Comportement

Chaque append d'audit écrit d'abord `audit.db`, puis avance l'ancre (`entry_count`, `tip_hmac`, `reset_count`) dans `control.db`. L'ouverture exige toujours que le HMAC de l'entrée n° `entry_count` de l'ancre (ou `GENESIS` si le compte vaut 0) soit égal à `tip_hmac`. Un écart authentique borné (au plus 2 entrées, y compris depuis une ancre à 0/`GENESIS`) peut être rattrapé au démarrage ; un échec d'écriture de l'ancre bloque ensuite toute opération auditée jusqu'au redémarrage.

Pendant que `serve` tourne, chaque écriture d'audit ne contrôle que la **pointe** et le **compte** attendus par le processus (plus l'identité du fichier journal : unlink, renommage par-dessus, troncature à 0 octet, ou erreur SQLite → désynchronisation, HTTP 500 / arrêt LIFO). Une altération au milieu de la chaîne, qui exige la clé maître pour être fabriquée, n'est vue que par `verify-audit` ou à la prochaine ouverture — un MAC de préfixe externe viendra plus tard.

`tonacle admin verify-audit` est strictement en lecture seule (aucun chmod, aucune création). Il recalcule le SHA-256 de chaque archive `archived_as` citée par une entrée `audit_reset` : archive absente, symlink, ou contenu différent → refus. Un `--data-dir` absent est refusé (`data dir not found`) pour toute commande `admin` : seul `serve` initialise un coffre. Un dossier existant mais vide, ou qui ne contient que des fichiers sans rapport avec le coffre, est également refusé par toute commande `admin` / import (message `no vault in '<path>'; create one with tonacle serve --data-dir '<path>'`, chemin entre guillemets shell). Un coffre partiel (moins des 6 bases initialisées `health.db` / `finance.db` / `home.db` / `docs.db` / `audit.db` / `control.db`) est refusé avec la liste des fichiers manquants — aucune recréation silencieuse. Les six bases et les archives doivent être des **fichiers réguliers** (`lstat` ; un symlink est refusé). Seul `serve` crée un coffre, et uniquement dans un dossier absent ou totalement vide.

`serve` et `reset-audit` prennent un verrou exclusif `flock(1)` util-linux sur le data-dir. **Ce verrou est Linux-only** (binaire `flock` d’util-linux) : c’est un prérequis à lever avant toute release qui annoncerait macOS ou Windows. Si le binaire `flock` est absent ou ne peut pas être lancé, la commande refuse avec `serve lock unavailable` et ne crée rien. Un `--data-dir` qui pointe vers un fichier (et non un répertoire) est refusé avec `data dir is not a directory`.

À l’ouverture, `serve` refuse si la chaîne d’audit n’est pas authentique (préfixe stable `audit chain is not authentic`, avec le premier index cassé quand il est connu), même lorsque le nombre d’entrées et le tip correspondent encore à l’ancre (un lien modifié sans recalcul des HMAC). Le message impose de **copier le data-dir avant toute action**, puis propose dans l’ordre : restaurer une sauvegarde à froid ; sinon `tonacle admin reset-audit --acknowledge-loss --data-dir '<chemin>' --master-key-file <clé>` (chemin réel injecté, entre guillemets shell).

`reset-audit` (clé maître obligatoire ; refusé tant que `serve` tourne) refuse une chaîne **intègre** (`journal intègre, rien à réinitialiser`) sans rien écrire. Si `audit.db` est **absent** mais que les cinq autres bases sont présentes, le reset est accepté avec `reason: missing` : pas d’archive, et l’entrée `audit_reset` note l’absence avec le compte et la pointe attendus par l’ancre. Sinon, sur une chaîne cassée, il **n’efface jamais** l’ancien `audit.db` : il le renomme en `audit.db.broken-<horodatage UTC>` (et `-wal`/`-shm` s’ils existent), mode `0600`, et échoue si la cible existe déjà. L’entrée permanente `audit_reset` enregistre le SHA-256 du fichier archivé, le nombre d’entrées, le premier index cassé ou la raison (`chain_broken`, `anchor_mismatch`, `missing`, …), le compte/tip attendus par l’ancre, `previous_audit_reset_hmac` (HMAC de l’entrée `audit_reset` précédente lu **avant** l’archivage, ou `null` au premier reset), et démarre une nouvelle chaîne. Les bases de domaine (données métier) sont conservées. Une perte non déclarée reste refusée.

Les coffres créés avant le merge de #21 (chaîne `audit_reset` avec `previous_audit_reset_id`) ne sont pas pris en charge : il faut les recréer (nouveau data-dir + réimport).

Une restauration complète et cohérente du dossier, faite à froid, rouvre le coffre normalement.

Le binaire sous test est désigné par `TONACLE_BIN` (défaut : `dist/src/cli.js`). Voir `.cursor/skills/verify/SKILL.md` et `ARCHITECTURE.md`.

Aucune variable d'environnement ne peut désactiver une barrière du produit : voir `test/unit/no-env-escape.test.ts`.
