# Security policy

Use [GitHub private vulnerability reporting](https://github.com/ryanzen9/Davora/security/advisories/new) for suspected vulnerabilities. Do not open a public issue or pull request with exploit details.

Include the affected commit, client, expected access boundary, impact and minimal steps using synthetic data on an instance you control. Remove tokens, cookies, account IDs, real file paths, personal data and request bodies containing secrets.

Davora is preparing its first release. Fixes target the main branch. No older release line is maintained. If a credential leaked, revoke it immediately and review access logs. Restrict an uninitialized installation before creating its first administrator.
