# Isoler le coffre de votre client IA

Objectif : le client IA (Cursor, Claude Desktop, etc.) ne doit pouvoir **que** appeler l’HTTP local avec un jeton MCP d’agrégats. Il ne doit pas partager le compte shell qui détient la clé maître, le volume `/data`, ni les bases SQLCipher.

## Architecture recommandée

1. **Docker** — image locale (`docker compose up --build -d`), volume nommé, secret Docker pour la clé maître, publication `127.0.0.1:8787` uniquement. Voir le README Installation.
2. **Utilisateur hôte distinct** — le compte qui lance le client IA n’est **pas** celui qui possède `secrets/master.key`, et **n’utilise jamais** l’uid `10001` (réservé à l’image Docker).
3. **Jeton MCP dédié** — agrégats seuls (`mode: aggregate_only`), `max_sensitivity` au plancher du domaine (health → `secret`), `not_before` récent (lundi UTC), `expires_at` court (heures), `allowed_metrics` minimal.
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

Depuis le compte administrateur du coffre (pas le compte client). L’image tourne déjà en UID `10001` ; le `-u 10001` ci-dessous est explicite.

Écrire la politique **dans** le conteneur (pas de `docker cp`) :

```bash
docker compose exec -T -u 10001 tonacle sh -c 'cat > /tmp/policy.json' <<'EOF'
{
  "domains": ["health"],
  "kinds": ["metric"],
  "allowed_fields": ["value"],
  "mode": "aggregate_only",
  "min_bucket_size": 5,
  "max_sensitivity": "secret",
  "granularity": "all",
  "allowed_metrics": ["heart_rate"],
  "not_before": "2026-12-28T00:00:00Z",
  "expires_at": "2026-12-31T12:00:00Z"
}
EOF

docker compose exec -T -u 10001 tonacle node dist/src/cli.js admin mint-mcp-token \
  --data-dir /data --master-key-file /run/secrets/master_key \
  --policy-file /tmp/policy.json
```

Exemple de politique minimale (à adapter) : `max_sensitivity` au plancher du domaine (pas au-dessus), `not_before` = lundi `00:00:00.000` UTC récent, `expires_at` à quelques heures / jours — pas des années. Ne donnez au client que les métriques dont il a besoin.

## Brancher le client (HTTP loopback seulement)

Le client appelle `http://127.0.0.1:8787/mcp` avec `Authorization: Bearer <jeton>`.

Le serveur refuse tout `Host` hors `127.0.0.1:8787` / `localhost:8787` et tout `Origin` présent hors `http://127.0.0.1:8787` / `http://localhost:8787` (protection DNS rebinding ; pas de wildcard). Les cas refusés incluent notamment : Host absent, `evil.test`, mauvais port, `Origin: null`, `https://…`, Origin sur un autre port, Origin externe.

Guide pas à pas Cursor + Claude Desktop (`mcp-remote`), rotation, checklist : [clients-ia.md](./clients-ia.md). Preuve CI : `npm run docker:prove-mcp`.

## Rotation en cas de fuite

1. `tonacle admin revoke-token --token-id <id>` (via `docker compose exec` côté admin).
2. Mint d’un nouveau jeton avec une politique au moins aussi stricte.
3. Remplacer le jeton dans le `mcp.json` global (toujours `0600`).
4. Si la clé maître a pu fuir : traiter comme compromission du coffre (nouvelle clé + nouveau volume ; l’ancien volume reste chiffré avec l’ancienne clé).

## Rappel DNS rebinding (Docker)

Dans le conteneur uniquement : `--http-bind 0.0.0.0 --public-port <port publié> --container-bind-any`, avec un marqueur `/.dockerenv` ou `/run/.containerenv` (fichier régulier appartenant à root). Pas de variable d’environnement de confiance. L’allowlist reste exacte sur le **port publié côté hôte**, jamais sur une adresse non loopback, jamais « accepter tout Host ». Le binaire natif hors conteneur refuse `0.0.0.0` (une variable d’environnement ne suffit pas) ; `::` est toujours refusé.
