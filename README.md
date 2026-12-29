# tonacle

Coffre de données personnelles souverain et local-first (AGPL-3.0-only).

- **Tranche 1** : binaire `tonacle` (`serve` / `admin`), ingestion HTTP, passerelle MCP Streamable HTTP, jetons hachés dans `control.db`, audit chaîné HMAC, révocation.
- Harnais boîte noire (9 scénarios) + matrice de mutants.

```bash
npm ci
npm run build
npm run verify
```

## Essayer le coffre

```bash
npm run build
DATA=$(mktemp -d)
printf '%s' 'dev-master-passphrase' > "$DATA/master"
chmod 600 "$DATA/master"

node dist/src/cli.js serve \
  --data-dir "$DATA/vault" \
  --master-key-file "$DATA/master" \
  --http-host 127.0.0.1 --http-port 0 \
  --ready-file "$DATA/ready.json"

# dans un autre shell — mint + ingest + MCP via le SDK / curl
# (ne jamais passer la clé maître en argv ou via l'environnement)
```

Le binaire sous test est désigné par `TONACLE_BIN` (défaut : `dist/src/cli.js`). Voir `.cursor/skills/verify/SKILL.md` et `ARCHITECTURE.md`.
