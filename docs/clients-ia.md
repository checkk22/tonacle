# Brancher un client IA sur le coffre (10 minutes)

Guide pour **Thomas**, sur sa machine. Objectif : un jeton MCP **lecture seule**, agrégats seulement, dans Cursor (HTTP) et Claude Desktop (`mcp-remote`), sans jamais donner au client IA la clé maître, le volume `/data`, ni l’accès Docker.

Prérequis : coffre déjà lancé via Docker (`docker compose up --build -d`), port `127.0.0.1:8787`. Voir le [README Installation](../README.md#docker-recommandé-pour-lauto-hébergement) et [isoler-coffre-client-ia.md](./isoler-coffre-client-ia.md).

## 1. Mint d’un jeton minimal (compte admin du coffre)

Depuis le compte qui administre le coffre — **pas** le compte du client IA.

Règles :

- `mode: "aggregate_only"`, `allowed_fields: ["value"]`
- `max_sensitivity` au plancher du domaine (`secret` pour `health`)
- `granularity: "week"` (ou `"all"` si vous acceptez le total, sans min/max)
- `allowed_metrics` minimal (ex. seulement `heart_rate`)
- `not_before` = lundi `00:00:00.000` UTC
- `expires_at` **court** : quelques heures à quelques jours ; **jamais plus de 90 jours**. Renouveler avec `rotate-token`.

```bash
# expires_at = maintenant + 7 jours (≤ 90 jours)
EXPIRES="$(node -e 'console.log(new Date(Date.now()+7*86400e3).toISOString())')"

docker compose exec -T -u 10001 tonacle sh -c 'cat > /tmp/policy.json' <<EOF
{
  "domains": ["health"],
  "kinds": ["metric"],
  "allowed_fields": ["value"],
  "mode": "aggregate_only",
  "min_bucket_size": 5,
  "max_sensitivity": "secret",
  "granularity": "week",
  "allowed_metrics": ["heart_rate"],
  "not_before": "2024-11-04T00:00:00.000Z",
  "expires_at": "$EXPIRES"
}
EOF

docker compose exec -T -u 10001 tonacle node dist/src/cli.js admin mint-mcp-token \
  --data-dir /data --master-key-file /run/secrets/master_key \
  --policy-file /tmp/policy.json
```

Notez `token` et `token_id`. Le secret brut ne doit **jamais** entrer dans un dépôt Git.

## 2. Cursor — `mcp.json` **global** seulement

Fichier : `~/.cursor/mcp.json` (utilisateur du client IA).

```bash
umask 077
cat > ~/.cursor/mcp.json <<'EOF'
{
  "mcpServers": {
    "tonacle": {
      "url": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer REMPLACER_PAR_LE_JETON"
      }
    }
  }
}
EOF
chmod 0600 ~/.cursor/mcp.json
```

- **Oui** : `~/.cursor/mcp.json` en mode `0600`.
- **Non** : `.cursor/mcp.json` **dans un projet** (souvent versionné, partagé, ou lu par d’autres outils).
- Redémarrer Cursor / recharger les serveurs MCP après écriture.

## 3. Claude Desktop — pont `mcp-remote` (stdio → HTTP)

Claude Desktop parle MCP en **stdio**. Le pont officiel de la communauté est `mcp-remote` (version épinglée côté dépôt : **0.21.1** ; en local vous pouvez `npx -y mcp-remote@0.21.1 …`).

Fichier typique (macOS) : `~/Library/Application Support/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "tonacle": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote@0.21.1",
        "http://127.0.0.1:8787/mcp",
        "--header",
        "Authorization: Bearer REMPLACER_PAR_LE_JETON",
        "--no-oauth"
      ]
    }
  }
}
```

- `--no-oauth` : le coffre s’authentifie par Bearer, pas par OAuth navigateur.
- Préférez un fichier d’en-têtes `0600` + `--header-file` si vous voulez éviter le jeton dans la ligne de commande (`ps`).
- Redémarrer Claude Desktop après modification.

### Host / Origin (prouvé en CI)

Contre `http://127.0.0.1:8787/mcp`, `mcp-remote@0.21.1` :

- **ne réécrit pas** `Host` : il envoie l’autorité de l’URL (`127.0.0.1:8787`), acceptée par le coffre ;
- **n’ajoute pas** d’en-tête `Origin` (l’absence d’`Origin` est acceptée ; un `Origin` étranger est refusé).

Ne pointez donc **pas** Claude vers un hostname non loopback, un mauvais port, ou une URL qui ferait émettre un autre `Host`.

## 4. Compte shell du client IA ≠ groupe `docker`

Un membre du groupe `docker` peut `docker exec` / `docker cp` / monter le volume : **équivalent root** sur le coffre.

- Le client IA (Cursor, Claude) **ne doit jamais** tourner depuis un compte membre de `docker`.
- Ce compte doit **échouer** à `docker exec`, `docker cp` et `docker run -v` sur le volume du coffre.
- Socket Docker hôte en `660` root:docker (pas world-writable).
- Ne jamais attribuer l’uid `10001` (USER de l’image) au compte client IA.

Détails : [isoler-coffre-client-ia.md](./isoler-coffre-client-ia.md).

## 5. Rotation et révocation

**Expiration / fuite suspectée**

```bash
# Révoquer l’ancien
docker compose exec -T -u 10001 tonacle node dist/src/cli.js admin revoke-token \
  --data-dir /data --master-key-file /run/secrets/master_key \
  --token-id <token_id>

# Ou renouveler atomiquement (mint + revoke dans une transaction)
docker compose exec -T -u 10001 tonacle node dist/src/cli.js admin rotate-token \
  --data-dir /data --master-key-file /run/secrets/master_key \
  --token-id <token_id> --policy-file /tmp/policy.json
```

Puis remplacer le Bearer dans `~/.cursor/mcp.json` (et la config Claude), toujours en `0600`.

Si la **clé maître** a pu fuir : nouvelle clé + nouveau volume (l’ancien volume reste chiffré avec l’ancienne clé).

## 6. Checklist « ça marche si… »

Cochez sur votre machine :

- [ ] `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/ingest` → `405`
- [ ] Jeton minté avec `aggregate_only`, `allowed_metrics` minimal, `expires_at` ≤ 90 jours
- [ ] `~/.cursor/mcp.json` existe, mode `0600`, **pas** de `.cursor/mcp.json` de projet avec le jeton
- [ ] Cursor : outil `health_aggregate` visible ; appel `heart_rate` → semaines ; `steps` → refus opaque
- [ ] Claude Desktop : même comportement via `mcp-remote@0.21.1` + `--no-oauth`
- [ ] Compte du client IA : `groups` **sans** `docker` ; `docker exec` échoue
- [ ] `docker compose exec … admin verify-audit` → `"ok":true` avec des `allow` et des `deny`

Données de démo : `examples/heart-rate-weeks.csv` (import admin), semaines attendues `2024-W45` / `W46` / `W47`.

## 7. Ce qui est prouvé en CI vs ce qui reste à vous

**Prouvé automatiquement** (`scripts/prove-mcp-clients.sh` / `npm run docker:prove-mcp`, job GitHub `docker`) contre l’image Docker locale, CSV fictif, jeton court :

| Client | Transport | Appels |
| --- | --- | --- |
| SDK officiel | Streamable HTTP + `Authorization: Bearer` | `initialize`, `tools/list`, `health_aggregate(heart_rate)` → 3 semaines, `steps` → `PERMISSION_DENIED` |
| `mcp-remote@0.21.1` | stdio → HTTP (comme Claude Desktop) | mêmes appels ; Host = autorité URL, pas d’`Origin` |
| Audit | `verify-audit` | `"ok":true` avec `allow` et `deny` |

**Pas prouvé en CI** (à cocher sur votre poste) :

- l’UI Cursor / Claude Desktop elles-mêmes (reload MCP, boîte de dialogue outils) ;
- que votre compte OS n’est pas dans `docker` ;
- que le fichier global est bien `0600` et qu’aucun `mcp.json` de projet ne fuit le jeton ;
- un vrai export Apple Health (hors périmètre de cette preuve).

Ne mergez / ne déployez un jeton longue durée que si la checklist ci-dessus est verte.
