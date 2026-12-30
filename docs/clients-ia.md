# Brancher un client IA sur le coffre (10 minutes)

Guide pour **Thomas**, sur sa machine. Objectif : un jeton MCP **lecture seule**, agrégats seulement, dans Cursor (HTTP) — et éventuellement Claude Desktop via `mcp-remote` quand le couple OS + machine le permet — sans jamais donner au client IA la clé maître, le volume `/data`, ni l’accès Docker.

Prérequis : coffre déjà lancé via Docker (`docker compose up --build -d`), port `127.0.0.1:8787`. Voir le [README Installation](../README.md#docker-recommandé-pour-lauto-hébergement) et [isoler-coffre-client-ia.md](./isoler-coffre-client-ia.md).

## Parcours A ou B

### A — Essai rapide depuis le compte de Thomas (DONNÉES DE DÉMO UNIQUEMENT)

Utilisez **uniquement** le CSV fictif `examples/heart-rate-weeks.csv` (étape 0). Aucune vraie donnée personnelle.

Ce compte est **probablement membre du groupe `docker`**. Un membre de `docker` peut `docker exec` / `docker cp` / monter le volume du coffre : c’est **équivalent root**. L’isolation n’existe pas dans ce parcours — c’est acceptable uniquement pour découvrir Cursor contre la démo, jamais pour un coffre réel.

### B — Mise en place isolée (obligatoire avant toute vraie donnée)

Créez un compte client dédié **hors** du groupe `docker`, distinct du compte admin du coffre, et lancez Cursor (ou Claude Desktop, si applicable) **uniquement** depuis ce compte.

```bash
# Création (Linux) — adaptez le login si besoin
sudo adduser --disabled-password --gecos 'tonacle MCP client' tonacle-client

# Vérifications : pas de groupe docker, pas l’uid 10001 (USER de l’image)
id tonacle-client
groups tonacle-client
# attendu : pas de « docker » dans la liste ; uid ≠ 10001

# Doit échouer (pas d’accès au daemon)
sudo -u tonacle-client docker ps
sudo -u tonacle-client docker compose exec tonacle true
```

Le socket Docker hôte reste en `660` root:docker (pas world-writable). Détails : [isoler-coffre-client-ia.md](./isoler-coffre-client-ia.md).

## 0. Importer la démo CSV (sinon la lecture est vide)

Sans cet import, un jeton avec `not_before: "2024-11-04T00:00:00.000Z"` et `health_aggregate` sur `heart_rate` ne renvoie **aucune** semaine. L’image Docker n’embarque pas `examples/` : on pousse le fichier dans le conteneur, puis on importe.

Pour l’essai manuel (parcours A), importez le CSV partagé :

```bash
# Étape 0 — import démo heart_rate (examples/heart-rate-weeks.csv)
docker compose exec -T -u 10001 tonacle sh -c 'cat > /tmp/heart-rate-weeks.csv' \
  < examples/heart-rate-weeks.csv

docker compose exec -T tonacle node dist/src/cli.js admin import-csv \
  --data-dir /data --master-key-file /run/secrets/master_key \
  --domain health --source export-montre --sensitivity secret \
  --file /tmp/heart-rate-weeks.csv
# attendu : {"imported":17,"skipped":0,"excluded_frozen":0}
```

Semaines attendues ensuite : `2024-W45`, `2024-W46`, `2024-W47` (la `W48` sous le palier est omise).

La preuve CI (`npm run docker:prove-mcp`) importe en plus des lignes `steps` **synthétiques** (hors de `examples/heart-rate-weeks.csv`, générées par le script) pour que le refus opaque de `steps` ne puisse pas être confondu avec « pas de données ».

## 1. Mint d’un jeton minimal (compte admin du coffre)

Depuis le compte qui administre le coffre — **pas** le compte du client IA (parcours B).

Règles :

- `mode: "aggregate_only"`, `allowed_fields: ["value"]`
- `max_sensitivity` au plancher du domaine (`secret` pour `health`)
- `granularity: "week"` (ou `"all"` si vous acceptez le total, sans min/max)
- `allowed_metrics` minimal (ex. seulement `heart_rate`)
- `not_before` = lundi `00:00:00.000` UTC — pour la démo : **`2024-11-04T00:00:00.000Z`** (lundi de `2024-W45`)
- `expires_at` **court** : quelques heures à quelques jours ; **jamais plus de 90 jours**. Renouveler avec `rotate-token`.

Le plafond **90 jours** n’est appliqué par le serveur qu’à partir de [#30](https://github.com/checkk22/tonacle/pull/30) ; avant, choisissez vous-même `expires_at` ≤ 90 jours, et **pas de vraies données** avant #30.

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

Parcours A (démo) : fichier sous le home de Thomas.  
Parcours B : fichier sous le home de `tonacle-client` (ou équivalent), pas sous le compte admin.

Fichier : `~/.cursor/mcp.json`.

```bash
mkdir -p ~/.cursor
(
  set -C
  umask 077
  if [ -e "$HOME/.cursor/mcp.json" ]; then
    echo "refuse: ~/.cursor/mcp.json existe déjà — fusionnez à la main, ne pas écraser" >&2
  else
    cat > "$HOME/.cursor/mcp.json" <<'EOF'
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
    chmod 0600 "$HOME/.cursor/mcp.json"
  fi
)
```

- **Oui** : `~/.cursor/mcp.json` en mode `0600`.
- **Non** : `.cursor/mcp.json` **dans un projet** (souvent versionné, partagé, ou lu par d’autres outils).
- **Non** : écraser un `mcp.json` existant — fusionnez à la main.
- Redémarrer Cursor / recharger les serveurs MCP après écriture.

L’essai **v0.1** se fait avec **Cursor sous Linux** (loopback uniquement).

## 3. Claude Desktop — pont `mcp-remote` (stdio → HTTP)

Claude Desktop n’existe officiellement que sur **macOS** et **Windows**. tonacle **v0.1** est **Linux + loopback seulement** : l’essai v0.1 se fait avec Cursor sous Linux (section 2). Claude Desktop ne se teste que **depuis la même machine que le coffre** ; depuis un autre poste, la connexion quitte le loopback — **non supporté en v0.1** (accès LAN plus tard, derrière un reverse proxy TLS). La CI prouve le pont `mcp-remote` en stdio contre Docker, **pas** l’application Claude Desktop elle-même.

Faire tourner le coffre sur un Mac ou un Windows à côté de Claude Desktop est **non testé et non supporté en v0.1**. Si vous le tentez malgré tout sur la même machine : Claude parle MCP en **stdio** ; le pont est `mcp-remote` **0.21.1**.

**Ne pas** mettre le jeton dans `--header "Authorization: Bearer …"` : tout compte local peut le lire via `ps -ww`. Exemple principal = `--header-file` (fichier `0600`).

`npx -y mcp-remote@0.21.1` résout ses dépendances transitives **sans lockfile**. N’utilisez pas `npm install` / `npm install --save-exact` au quotidien : ils **re-résolvent** le graphe. Procédure honnête :

1. Dossier dédié avec un `package.json` et un `package-lock.json` **déjà figés** (produits une fois hors machine de prod, puis copiés tels quels — par ex. en extrayant la version `0.21.1` depuis un lock de confiance).
2. Ensuite **uniquement** `npm ci` dans ce dossier (installe exactement le lock ; ne le régénère pas).
3. Pointez Claude vers le binaire absolu `…/node_modules/.bin/mcp-remote`.

```bash
mkdir -p ~/tonacle-mcp-remote && cd ~/tonacle-mcp-remote
# Placez ici package.json + package-lock.json figés (mcp-remote@0.21.1).
# Ne lancez PAS npm install ici sur la machine qui détient le jeton.
npm ci
BIN="$HOME/tonacle-mcp-remote/node_modules/.bin/mcp-remote"

# Fichier d’en-têtes (0600) — chemin absolu
(
  set -C
  umask 077
  if [ -e "$HOME/tonacle.headers" ]; then
    echo "refuse: ~/tonacle.headers existe — éditez à la main" >&2
  else
    cat > "$HOME/tonacle.headers" <<EOF
Authorization: Bearer REMPLACER_PAR_LE_JETON
EOF
    chmod 0600 "$HOME/tonacle.headers"
  fi
)
```

Fichier typique (macOS) : `~/Library/Application Support/Claude/claude_desktop_config.json`

```bash
CFG="$HOME/Library/Application Support/Claude/claude_desktop_config.json"
# Windows : %APPDATA%\Claude\claude_desktop_config.json
mkdir -p "$(dirname "$CFG")"
(
  set -C
  umask 077
  if [ -e "$CFG" ]; then
    echo "refuse: $CFG existe déjà — fusionnez à la main, ne pas écraser" >&2
  else
    cat > "$CFG" <<EOF
{
  "mcpServers": {
    "tonacle": {
      "command": "$HOME/tonacle-mcp-remote/node_modules/.bin/mcp-remote",
      "args": [
        "http://127.0.0.1:8787/mcp",
        "--header-file",
        "$HOME/tonacle.headers",
        "--no-oauth"
      ]
    }
  }
}
EOF
    chmod 0600 "$CFG"
  fi
)
```

- `--no-oauth` : le coffre s’authentifie par Bearer, pas par OAuth navigateur.
- `chmod 0600` sur **le fichier d’en-têtes** et sur **`claude_desktop_config.json`**.
- Redémarrer Claude Desktop après modification.
- Contrôle : `ps -ww -p <pid>` sur le process `mcp-remote` ne doit **pas** contenir le jeton.

### Host / Origin (prouvé en CI sur `mcp-remote`, pas sur l’UI Claude)

Contre `http://127.0.0.1:8787/mcp`, `mcp-remote@0.21.1` :

- **ne réécrit pas** `Host` : il envoie l’autorité de l’URL (`127.0.0.1:8787`), acceptée par le coffre ;
- **n’ajoute pas** d’en-tête `Origin` (l’absence d’`Origin` est acceptée ; un `Origin` étranger est refusé).

Ne pointez donc **pas** vers un hostname non loopback, un mauvais port, ou une URL qui ferait émettre un autre `Host`.

## 4. Rotation et révocation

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

Puis remplacer le Bearer dans `~/.cursor/mcp.json` / `tonacle.headers` (et la config Claude si utilisée), toujours en `0600`.

Si la **clé maître** a pu fuir : nouvelle clé + nouveau volume (l’ancien volume reste chiffré avec l’ancienne clé).

## 5. Checklist « ça marche si… »

### Parcours A (démo uniquement)

- [ ] Étape 0 : import → `{"imported":17,...}` (ou `skipped:17` au rejeu)
- [ ] `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8787/ingest` → `405`
- [ ] Jeton minté avec `aggregate_only`, `not_before` démo, `expires_at` ≤ 90 jours (plafond serveur = #30)
- [ ] `mkdir -p ~/.cursor` ; `mcp.json` créé seulement s’il n’existait pas ; mode `0600` ; **pas** de `.cursor/mcp.json` de projet avec le jeton
- [ ] Cursor : `health_aggregate` ; `heart_rate` → semaines W45–W47 ; `steps` → refus opaque
- [ ] Conscience : ce compte est probablement dans `docker` (= root) — **pas** pour de vraies données

### Parcours B (avant vraies données)

- [ ] Compte client dédié créé ; `id` / `groups` **sans** `docker` ; uid ≠ `10001`
- [ ] `docker ps` / `docker compose exec` échouent sous ce compte
- [ ] Cursor lancé **uniquement** depuis ce compte ; `mcp.json` global `0600` sous son home
- [ ] Même checklist fonctionnelle que A (ingest 405, agrégats, deny opaque)
- [ ] (Optionnel) Claude Desktop **seulement** si coffre + appli sur la **même** machine macOS/Windows — hors essai Linux v0.1 ; `mkdir -p` du dossier config ; **pas d’écrasement** si le fichier existe (fusion manuelle) ; `claude_desktop_config.json` et `tonacle.headers` en `0600` ; jeton via `--header-file` (absent de `ps -ww`)

## 6. Ce qui est prouvé en CI vs ce qui reste à vous

**Prouvé automatiquement** (`scripts/prove-mcp-clients.sh` / `npm run docker:prove-mcp`, job GitHub **`docker-smoke`**) contre l’image Docker locale, CSV fictif + steps synthétiques, jeton court, projet compose isolé :

| Client | Transport | Appels |
| --- | --- | --- |
| SDK officiel | Streamable HTTP + `Authorization: Bearer` | `initialize`, `tools/list`, `health_aggregate(heart_rate)` → 3 semaines, `steps` → `PERMISSION_DENIED` |
| `mcp-remote@0.21.1` | stdio → HTTP via `--header-file` | mêmes appels ; Host = autorité URL, pas d’`Origin` ; jeton absent de `ps -ww` |
| Host | `Host: evil.example` | HTTP 403 |
| Audit | `verify-audit` | `"ok":true` avec `allow` et `deny` |

**Pas prouvé en CI** (à cocher sur votre poste) :

- l’UI Cursor elle-même (reload MCP, boîte de dialogue outils) ;
- l’application Claude Desktop (hors Linux v0.1 ; la CI ne couvre que le pont `mcp-remote`) ;
- qu’un compte client hors `docker` est bien utilisé pour de vraies données (parcours B) ;
- que le fichier global est bien `0600` et qu’aucun `mcp.json` de projet ne fuit le jeton ;
- un vrai export Apple Health (hors périmètre de cette preuve) ;
- l’accès depuis une autre machine / le LAN (hors v0.1).

Ne mergez / ne déployez un jeton longue durée que si le parcours B et la checklist sont verts.
