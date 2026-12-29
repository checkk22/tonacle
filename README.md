# tonacle

> **Avertissement :** prototype de démonstration. Ne pas y stocker de vraies données personnelles.

Coffre de données personnelles souverain et local-first (AGPL-3.0-only).

- **Tranche 1** : binaire `tonacle` (`serve` / `admin`), ingestion HTTP de métriques, passerelle MCP Streamable HTTP en lecture agrégée, jetons hachés dans `control.db`, audit chaîné HMAC, révocation.
- Harnais boîte noire (9 scénarios) + matrice de mutants.

```bash
npm ci
npm run verify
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

# Jeton MCP valable une heure (max_sensitivity est obligatoire)
jq -n '{domains:["health"],kinds:["metric"],allowed_fields:["value"],mode:"aggregate_only",
        min_bucket_size:5,max_sensitivity:"secret",expires_at:(now+3600|todate)}' > "$D/policy.json"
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

La clé maître se transmet par `--master-key-file` (mode `0600`), `--master-key-fd` ou `--master-key-stdin`. Les jetons d'ingestion expirent après 30 jours, sauf si `--expires-at` est fourni.

## Limites des agrégats

L'agrégat porte sur les premiers points visibles, dans leur ordre d'insertion. Le palier vaut `min_bucket_size` arrondi au multiple de 5 supérieur, et la réponse ne change qu'à chaque palier complet. Ces protections laissent plusieurs fuites possibles :

- **Doublons ingérés** : chaque envoi compte comme un point. Une même mesure ingérée cinq fois, par exemple lors d'un rejeu, suffit à remplir un palier et sa valeur devient la moyenne. Quelqu'un qui peut aussi ingérer des valeurs connues peut compléter un palier et en déduire le point manquant.
- **Suppression d'enregistrements** : un enregistrement supprimé (tombstone) ou dont la sensibilité est relevée décale les points suivants. Comparer les réponses avant et après peut isoler un seul point.
- **Recoupement entre plusieurs jetons** : deux jetons aux `max_sensitivity` différents voient des ensembles de points différents, dont l'écart peut être inférieur à 5. Même avec un plafond identique, un jeton à petit palier révèle des groupes plus fins que ceux d'un jeton à grand palier. Ne confiez pas plusieurs jetons à un même lecteur.

Le binaire sous test est désigné par `TONACLE_BIN` (défaut : `dist/src/cli.js`). Voir `.cursor/skills/verify/SKILL.md` et `ARCHITECTURE.md`.
