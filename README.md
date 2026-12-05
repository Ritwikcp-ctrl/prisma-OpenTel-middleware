# Prisma 8 OpenTelemetry Tracing Middleware

A production-ready OpenTelemetry tracing middleware package for **Prisma 8**, built exclusively on Prisma 8's public `CrossFamilyMiddleware` SPI and the ADR 271 activity lifecycle.

## Repository Layout

- [`prisma-otel-middleware/`](./prisma-otel-middleware) — The publishable npm package (`@ritwikcp-ctrl/prisma-otel-middleware`), including source, TypeScript build config, SQLite & PostgreSQL (PGlite) integration tests, and package README.
- [`IMPLEMENTATION_GUIDE.md`](./IMPLEMENTATION_GUIDE.md) — Detailed engineering notes covering architecture, Prisma 8 SPI alignment, design rationale, and references.

## Quick Commands

```bash
cd prisma-otel-middleware
npm install
npm run build
npm test
```

## Publishing to npm

```bash
cd prisma-otel-middleware
npm login
npm publish --access public
```

`prepublishOnly` automatically runs `npm run build` so `dist/`, `README.md`, and `LICENSE` are included in the published package.
