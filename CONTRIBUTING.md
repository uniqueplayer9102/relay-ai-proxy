# Contributing

Thanks for helping improve Relay.

## Before you start

- Use Node.js 22 or newer.
- Search existing issues before opening a new one.
- For substantial changes, open an issue describing the behavior first.

## Local setup

```sh
npm install
npm run check
npm test
npm run build
```

Please add or update tests for routing, security, translation, and settings changes. Keep dashboard code dependency-free unless a dependency clearly earns its place.

## Pull requests

- Keep each pull request focused.
- Explain the user-visible behavior and any security implications.
- Do not commit `settings.json`, `tls.json`, certificates, private keys, logs, `dist/`, or `node_modules/`.
- Ensure `npm run check`, `npm test`, and `npm run build` pass.

## Reporting security issues

Do not open a public issue for a vulnerability. Follow [SECURITY.md](SECURITY.md).
