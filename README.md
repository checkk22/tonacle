# tonacle

Coffre de données personnelles souverain et local-first (AGPL-3.0-only).

- **Tranche 0** : contrats TypeScript, frontières de modules, migrations SQLCipher (pas de logique HTTP/MCP).
- Harnais de vérification boîte noire déjà sur `main`.

```bash
npm ci
npm run verify
```

Le binaire sous test est désigné par `TONACLE_BIN` (défaut : `dist/stub/cli.js`). Voir `.cursor/skills/verify/SKILL.md` et `ARCHITECTURE.md`.
