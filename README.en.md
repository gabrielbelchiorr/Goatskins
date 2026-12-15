# GOATSKINS

**Counter-Strike 2 skin giveaway platform with Pix payments, live in production.**

🌐 **[goatskins.com.br](https://goatskins.com.br)** · 🇧🇷 [Versão em português](README.md)

| Home | Giveaway |
| --- | --- |
| ![Home](docs/img/home.png) | ![Giveaway page](docs/img/desktop.png) |

## About

A project I built on my own from idea to deployment and run in production: back end, front end, database, payment integration, security, tests and CI/CD.

- **Pix giveaways:** number picking, temporary reservation, QR code and copy-paste payment, confirmed automatically through Mercado Pago webhooks.
- **Verifiable draws:** the server publishes the SHA-256 hash of a secret seed beforehand and reveals it afterwards, so anyone can check the result (commit-reveal).
- **Admin panel:** operations (revenue, pending payments, refunds, deliveries), giveaways, presets, orders, users and roles, audit logs and site appearance.
- **Accounts:** e-mail verification, Brazilian mobile validation, password recovery, notifications and account deletion with anonymization (LGPD, Brazil's GDPR).
- **UX:** 3D skin viewer, animated roulette, mobile bottom navigation, loading, slow-network and offline indicators, skeleton loaders and accessibility.

## Technical highlights

- **Framework-less Node.js 22:** custom HTTP server, routing and validation. Only 2 production dependencies (`pg`, `qrcode-generator`) to keep the attack surface small.
- **PostgreSQL:** versioned migrations with advisory locks, transactions, fully parameterized SQL and concurrency control (12 users racing for the same number, only one wins).
- **Fraud-proof payments:** server-side pricing only, HMAC-signed webhooks, every order re-checked against the Mercado Pago API, idempotent processing.
- **Security:** TOTP MFA for admins with AES-256-GCM encrypted secrets, scrypt password hashing, CSP without `unsafe-inline`, CSRF, IDOR and mass-assignment protection, file-signature upload validation, persistent rate limits and Cloudflare Turnstile.
- **Quality:** 356 automated tests (unit, API against real PostgreSQL, browser, concurrency and security), GitHub Actions and CodeQL on every push, continuous deployment on Render.

## What I learned

- **Real money changes everything:** never trust the browser or a gateway notification alone; verify at the source and make every operation idempotent.
- **Security is a process:** I ran a defensive audit across 14 attack vectors (IDOR, XSS, SQL injection, privilege escalation, OTP, uploads) and turned every finding into a regression test.
- **Real concurrency:** database transactions and locks so two payments can never take the same number.
- **Fewer dependencies, more understanding:** building the server without a framework taught me what frameworks hide (cookies, CSRF, headers, body streaming).
- **Tests that protect production:** the suite refuses to run against anything but a disposable database.
- **Product is more than code:** mobile UX on weak connections, privacy compliance, operational alerts and an admin panel that surfaces what needs action first.

Setup and development instructions are in the [Portuguese README](README.md#desenvolvimento).
