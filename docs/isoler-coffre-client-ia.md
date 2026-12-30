# Isoler le coffre de votre client IA

Objectif : le client IA (Cursor, Claude Desktop, etc.) ne doit pouvoir **que** appeler l’HTTP local avec un jeton MCP d’agrégats. Il ne doit pas partager le compte shell qui détient la clé maître, le volume `/data`, ni les bases SQLCipher.

## Architecture recommandée

1. **Docker** — image locale (`docker compose up --build -d`), volume nommé, secret Docker pour la clé maître, publication `127.0.0.1:8787` uniquement. Voir le README Installation.
2. **Utilisateur hôte distinct** — le compte qui lance le client IA n’est **pas** celui qui possède `secrets/master.key`.
3. **Jeton MCP dédié** — agrégats seuls (`mode: aggregate_only`), `expires_at` court, `allowed_metrics` minimal, `max_sensitivity` aussi bas que possible.
4. **Config MCP globale 0600** — le jeton va dans le `mcp.json` **global** de l’utilisateur client (mode `0600`), **jamais** dans un `.cursor/mcp.json` de projet (souvent versionné ou partagé).

## Ne jamais lancer le client IA depuis un compte du groupe `docker`

Un membre du groupe `docker` peut parler au socket du daemon : c’est **équivalent root** (`docker exec`, `docker cp`, `docker run -v` sur le volume du coffre).

- **Ne lancez pas** le client IA depuis un compte membre de `docker`.
- Le compte « client IA » doit échouer à `docker exec`, `docker cp` et `docker run -v <volume-du-coffre>`.
- Le socket Docker hôte ne doit **pas** être world-writable (`666`) : sinon l’appartenance au groupe `docker` ne protège plus rien. Mode attendu : `660` root:docker (ou socket rootless privé au compte dédié).
- Si vous avez besoin de Docker pour autre chose sous le même poste : utilisez **Docker rootless** sous un compte dédié (pas le compte admin du coffre, pas un compte avec accès root au daemon système).

## Ce que le client IA ne doit pas avoir

- Shell ou fichiers sur le **même compte** que le coffre (clé, volume, `docker compose exec`).
- Accès au secret Docker / `secrets/master.key`.
- Accès en lecture à `/data` (bases `*.db`, `control.db`, `audit.db`).
- Capacité à lancer `tonacle admin` contre le coffre (mint, revoke, import, reset-audit).
- Accès au socket Docker (groupe `docker` ou rootless mal isolé).

## Mint d’un jeton agrégats seuls

Depuis le compte administrateur du coffre (pas le compte client) :

```bash
docker compose exec -u 10001 tonacle node dist/src/cli.js admin mint-mcp-token \
  --data-dir /data --master-key-file /tmp/tonacle-master-key \
  --policy-file /tmp/policy.json
```

Exemple de politique minimale (à adapter) :

```json
{
  "domains": ["health"],
  "kinds": ["metric"],
  "allowed_fields": ["value"],
  "mode": "aggregate_only",
  "min_bucket_size": 5,
  "max_sensitivity": "secret",
  "granularity": "all",
  "allowed_metrics": ["heart_rate"],
  "not_before": "1969-12-29T00:00:00Z",
  "expires_at": "2026-12-31T23:59:59Z"
}
```

Choisissez un `expires_at` proche (heures ou jours, pas des années). Ne donnez au client que les métriques dont il a besoin.

## Brancher le client (HTTP loopback seulement)

Le client appelle `http://127.0.0.1:8787/mcp` avec `Authorization: Bearer <jeton>`.

Le serveur refuse tout `Host` hors `127.0.0.1:8787` / `localhost:8787` et tout `Origin` présent hors `http://127.0.0.1:8787` / `http://localhost:8787` (protection DNS rebinding ; pas de wildcard). Les cas refusés incluent notamment : Host absent, `evil.test`, mauvais port, `Origin: null`, `https://…`, Origin sur un autre port, Origin externe.

## Rotation en cas de fuite

1. `tonacle admin revoke-token --token-id <id>` (via `docker compose exec` côté admin).
2. Mint d’un nouveau jeton avec une politique au moins aussi stricte.
3. Remplacer le jeton dans le `mcp.json` global (toujours `0600`).
4. Si la clé maître a pu fuir : traiter comme compromission du coffre (nouvelle clé + nouveau volume ; l’ancien volume reste chiffré avec l’ancienne clé).

## Rappel DNS rebinding (Docker)

Dans le conteneur : `--http-bind 0.0.0.0 --public-port <port publié>`. L’allowlist reste exacte sur le **port publié côté hôte**, jamais sur une adresse non loopback, jamais « accepter tout Host ».
