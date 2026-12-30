# Home Assistant → Mosquitto (ACL) → tonacle

Exemple prêt à copier : une **porte** et une **présence** publiées vers tonacle en `kind: "state"`, vocabulaire fermé exact. Les entités `binary_sensor.front_door` et `person.alice` sont des **exemples** — remplacez-les par vos propres entités Home Assistant partout (YAML, ACL, souscriptions).

Un état rare (alarme, absence courte) fait disparaître toute sa semaine.  
Ce qui est garanti : ni le nombre ni l'heure de l'état rare ne sortent.  
Ce qui n'est pas garanti : sur un capteur à cadence fixe, une semaine masquée signale qu'un état rare s'est produit — ne jamais écrire qu'une absence est invisible.  
Pour plus de semaines visibles : baisser `min_bucket_size` en connaissance de cause, ou se limiter aux métriques.

## Piège : `mqtt_statestream` et `retain`

Dans le core Home Assistant (`homeassistant/components/mqtt_statestream/__init__.py`), chaque publication est :

```python
await mqtt.async_publish(hass, f"{mybase}state", payload, 1, True)
#                                                      qos=1  retain=True
```

Tonacle **rejette** tout message MQTT `retain` (`mqtt:reject:retained:sub:<id>`). Le payload Statestream est en outre l’état brut (`on`), pas `{"value":"on"}`.

**Ne pointez pas tonacle sur Statestream.** Utilisez des automatisations `mqtt.publish` avec `retain: false` (fichiers de ce dossier). Si vous documentez Statestream, limitez-le ainsi — jamais un domaine entier ni un include global :

```yaml
mqtt_statestream:
  base_topic: ha_statestream
  include:
    entities:
      - binary_sensor.front_door   # exemple — remplacez
      - person.alice               # exemple — remplacez
```

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `mosquitto/mosquitto.conf` | Listener, auth, ACL |
| `mosquitto/acl` | `ha` write-only sur 2 topics ; `tonacle` read-only |
| `mosquitto/passwd.example` | Comment générer `passwd` |
| `homeassistant/configuration.yaml` | HA + include automations |
| `homeassistant/automations.yaml` | `mqtt.publish` porte + présence (exemples) |
| `tonacle.mqtt.json` | Souscriptions `kind: state` (à copier, pas à committer tel quel) |
| `docker-compose.yml` | Mosquitto + HA (port MQTT loopback) |
| `proof/run-proof.mjs` | Preuve conteneur réelle |

## ACL Mosquitto (copier)

`acl_file` est **obligatoire**. Sans lui, tout compte authentifié lit et écrit tous les topics.

```
user ha
topic write tonacle/home/front_door
topic write tonacle/home/presence

user tonacle
topic read tonacle/home/front_door
topic read tonacle/home/presence
```

Génération des mots de passe (depuis `docs/home-assistant-mqtt/` ; ne gardez **jamais** de secret d’exemple) :

```bash
HA_PASS="$(openssl rand -base64 24)"
TONACLE_PASS="$(openssl rand -base64 24)"
mosquitto_passwd -b -c mosquitto/passwd ha "$HA_PASS"
mosquitto_passwd -b mosquitto/passwd tonacle "$TONACLE_PASS"
# Image eclipse-mosquitto:2 : uid/gid mosquitto = 1883. Le fichier est monté
# en lecture seule ; Mosquitto doit pouvoir l'ouvrir.
sudo chown 1883:1883 mosquitto/passwd
sudo chmod 0640 mosquitto/passwd
```

Notez `$HA_PASS` / `$TONACLE_PASS` pour la config MQTT HA et la copie de `tonacle.mqtt.json`. `0640` + propriétaire `1883:1883` : seul l’utilisateur/groupe Mosquitto du conteneur lit le fichier. Alternative plus large : `chmod 0644` (tout le monde sur l’hôte peut lire le hash) — à éviter hors démo. Un simple `chmod 0600` sans `chown` laisse le fichier à votre uid hôte : le processus `mosquitto` (1883) obtient `Unable to open pwfile` et le broker s’arrête.

Dans `mosquitto.conf`, gardez `listener 1883` **sans** adresse. Un `listener 1883 127.0.0.1` *dans* le conteneur rendrait le broker injoignable depuis HA, tonacle et le port publié.

`docker-compose.yml` publie le broker en `127.0.0.1:1883:1883` (loopback hôte uniquement). Dès que le broker n’est pas sur la même machine que tonacle, `mqtts://` et `broker.ca` sont obligatoires.

## Souscription tonacle (copier)

1. Copiez `tonacle.mqtt.json` hors du dépôt (ne committez pas vos secrets).
2. Remplacez `username` / `password` par `$TONACLE_PASS` (jamais le placeholder `CHANGE_ME_GENERATE_WITH_OPENSSL`).
3. Ajustez les topics / `state` / `values` à vos entités.
4. `chmod 0600` sur la copie — sinon `serve --mqtt-config` refuse le fichier.

```bash
cp tonacle.mqtt.json /chemin/prive/tonacle.mqtt.json
# éditer password="$TONACLE_PASS" (et topics si besoin)
chmod 0600 /chemin/prive/tonacle.mqtt.json
# tonacle serve --mqtt-config /chemin/prive/tonacle.mqtt.json …
```

## Automatisations HA (copier)

Voir `homeassistant/automations.yaml` : exemples `binary_sensor.front_door` et `person.alice` — remplacez par vos entités ; payload `{"value":"…"}`, `retain: false`, `qos: 0`.

Configurer l’intégration MQTT (UI) avec l’utilisateur `ha` / `$HA_PASS` vers le broker.

## Add-on Mosquitto (HA OS)

Sur Home Assistant OS, l’add-on officiel Mosquitto peut charger une ACL via l’option `customize` et des fichiers sous `/share/mosquitto` — voir la [doc officielle de l’add-on (`DOCS.md`)](https://github.com/home-assistant/addons/blob/master/mosquitto/DOCS.md).

Mêmes règles que l’exemple compose ci-dessus : `acl_file` est **obligatoire** (sans lui tout compte authentifié lit et écrit tous les topics) ; générez les mots de passe (`openssl rand -base64 24`) — ne gardez **jamais** un placeholder (`change-me`, `tonacle-secret`, …) ; copiez `tonacle.mqtt.json`, mettez le secret généré, puis `chmod 0600` (sinon `serve` refuse le fichier). Dès que tonacle et le broker ne sont pas sur la même machine, `mqtts://` et `broker.ca` sont obligatoires. Les topics ci-dessous reprennent les exemples `binary_sensor.front_door` / `person.alice` — remplacez-les par vos entités.

Déclarez `tonacle` **uniquement** dans les `logins` de l’add-on. Ne le créez **jamais** comme utilisateur Home Assistant (**Settings** → **People** → **Users**) : un compte HA ouvre l’interface et l’API, ce qui n’est pas le rôle de ce client MQTT lecture seule.

```bash
TONACLE_PASS="$(openssl rand -base64 24)"
# noter $TONACLE_PASS pour logins + tonacle.mqtt.json
```

```yaml
logins:
  - username: tonacle
    password: "<TONACLE_PASS>"   # jamais un placeholder
customize:
  active: true
  folder: mosquitto
```

Créer `/share/mosquitto/acl.conf` (pointeur `acl_file` — obligatoire) :

```text
acl_file /share/mosquitto/accesscontrollist
```

Créer `/share/mosquitto/accesscontrollist`. La doc exige `homeassistant` et `addons` en `topic readwrite #` ; l’équivalent de l’utilisateur `tonacle` de cet exemple est une lecture seule sur les deux topics exacts :

```text
user addons
topic readwrite #

user homeassistant
topic readwrite #

user tonacle
topic read tonacle/home/front_door
topic read tonacle/home/presence
```

Vérification à exécuter : dans un terminal, abonnez-vous avec un compte autorisé en lecture (par ex. `homeassistant`) ; dans un autre, publiez avec `tonacle`. Le message ne doit **pas** arriver chez l’abonné (en QoS 0, `mosquitto_pub` peut quand même quitter avec le code 0 — l’ACL ignore l’écriture sans toujours renvoyer d’erreur client) :

```bash
# Terminal 1
mosquitto_sub -h <broker> -u homeassistant -P '<mot-de-passe-ha>' \
  -t tonacle/home/front_door -v

# Terminal 2 — doit être ignoré / sans livraison
mosquitto_pub -h <broker> -u tonacle -P "$TONACLE_PASS" \
  -t tonacle/home/front_door -m '{"value":"on"}' -q 0
```

Si l’ACL tient, le terminal 1 reste silencieux. Un `mosquitto_pub` avec `homeassistant` sur le même topic doit en revanche apparaître dans le terminal 1.

Non testé sur HA OS ; le format ACL ci-dessus a été vérifié avec l’image `eclipse-mosquitto:2` (même syntaxe `user` / `topic read`, publish `tonacle` non livré à l’abonné).

## Preuve

```bash
npm run build
node docs/home-assistant-mqtt/proof/run-proof.mjs
# PROOF_CLEAN=1 pour arrêter les conteneurs à la fin
```

La preuve exécute les commandes de génération `passwd` / `chown` / `chmod` ci-dessus telles quelles, puis vérifie : refus de publish par `tonacle`, refus d’écriture HA hors des 2 topics, rejet `retained` après reconnexion (comportement Statestream : un abonné déjà connecté reçoit le live sans bit retain), import porte/présence via les automatisations HA, absence de fuite `light.kitchen`, lecture MCP de comptes sur une semaine ISO close (5 `on` + 5 `off`, palier B1), port MQTT non joignable depuis l’IP LAN de l’hôte.
