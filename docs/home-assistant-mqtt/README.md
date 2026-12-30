# Home Assistant → Mosquitto (ACL) → tonacle

Exemple prêt à copier : une **porte** (`binary_sensor` `on`/`off`) et une **présence** (`person` `home`/`not_home`) publiées vers tonacle en `kind: "state"`, vocabulaire fermé exact.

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
      - binary_sensor.front_door
      - person.alice
```

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `mosquitto/mosquitto.conf` | Listener, auth, ACL |
| `mosquitto/acl` | `ha` write-only sur 2 topics ; `tonacle` read-only |
| `mosquitto/passwd.example` | Comment générer `passwd` |
| `homeassistant/configuration.yaml` | HA + include automations |
| `homeassistant/automations.yaml` | `mqtt.publish` porte + présence |
| `tonacle.mqtt.json` | Souscriptions `kind: state` |
| `docker-compose.yml` | Mosquitto + HA |
| `proof/run-proof.mjs` | Preuve conteneur réelle |

## ACL Mosquitto (copier)

```
user ha
topic write tonacle/home/front_door
topic write tonacle/home/presence

user tonacle
topic read tonacle/home/front_door
topic read tonacle/home/presence
```

Génération des mots de passe :

```bash
mosquitto_passwd -b -c mosquitto/passwd ha 'ha-secret'
mosquitto_passwd -b mosquitto/passwd tonacle 'tonacle-secret'
chmod 600 mosquitto/passwd
```

## Souscription tonacle (copier)

Voir `tonacle.mqtt.json` : états fermés `on`/`off` et `home`/`not_home`, source `homeassistant`, topics exacts ci-dessus. Mode fichier `0600`, propriétaire = utilisateur qui lance `serve`.

## Automatisations HA (copier)

Voir `homeassistant/automations.yaml` : uniquement `binary_sensor.front_door` et `person.alice`, payload `{"value":"…"}`, `retain: false`, `qos: 0`.

Configurer l’intégration MQTT (UI) avec l’utilisateur `ha` vers le broker.

## Preuve

```bash
npm run build
node docs/home-assistant-mqtt/proof/run-proof.mjs
# PROOF_CLEAN=1 pour arrêter les conteneurs à la fin
```

La preuve vérifie : refus de publish par `tonacle`, refus d’écriture HA hors des 2 topics, rejet `retained` après reconnexion (comportement Statestream : un abonné déjà connecté reçoit le live sans bit retain), import porte/présence via les automatisations HA, absence de fuite `light.kitchen`, lecture MCP de comptes sur une semaine ISO close (5 `on` + 5 `off`, palier B1).
