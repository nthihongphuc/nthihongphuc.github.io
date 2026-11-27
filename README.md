# nthihongphuc.github.io

[![Deploy GitHub Pages](https://github.com/nthihongphuc/nthihongphuc.github.io/actions/workflows/deploy.yml/badge.svg)](https://github.com/nthihongphuc/nthihongphuc.github.io/actions/workflows/deploy.yml)
![Astro 5](https://img.shields.io/badge/Astro-5-BC52EE?style=flat-square&logo=astro&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_CSS-v4-06B6D4?style=flat-square&logo=tailwindcss&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-2EA44F?style=flat-square)](./LICENSE)

Engineering portfolio, open-source case study catalog, reproducible database benchmarks, interactive DBA labs, and technical knowledge hub for **Nguyễn Thị Hồng Phúc** — Database Administrator · DataOps & Data Platform Engineer.

Live site: [https://nthihongphuc.github.io](https://nthihongphuc.github.io)

## Architecture

- **Framework:** Astro 5 (`output: 'static'`, strict TypeScript via `astro/tsconfigs/strict`)
- **Styling:** Tailwind CSS v4 via `@tailwindcss/vite` + Primer-inspired neutral slate semantic tokens (light & dark mode persisted in `localStorage` with zero-FOUC inline init)
- **Content Collections:** Typed MDX collections (`src/content.config.ts`) for 6 deep Project Case Studies (`src/content/projects/`) and 4 Technical Research articles (`src/content/blog/`)
- **Live Public GitHub Sync:** `scripts/sync-github.mjs` pulls strictly public, non-fork, non-archived repositories from `https://api.github.com/users/nthihongphuc/repos` into `src/data/github-repos.json` with offline/rate-limit fallback and weekly Monday `02:00 UTC` GitHub Actions refreshes
- **Interactive Browser-Native Labs (`/labs`):**
  1. `src/lib/dba-tools/ddlLinter.ts` — PostgreSQL Zero-Downtime DDL Linter (`ZD001–ZD006`)
  2. `src/lib/dba-tools/nameMatcher.ts` — SQL Server → PostgreSQL Canonical-Token Matcher & Zero-Guess Collision Detector
  3. `src/lib/dba-tools/cutoverEstimator.ts` — SQL Server Wave Cutover Downtime & SLA Estimator
- **Verification & Security Hygiene:** Vitest unit suite (`tests/dba-tools.test.ts`), `astro check`, post-build `dist/` route/SEO/link/allowlist verifier (`scripts/verify-dist.mjs`), and zero-finding strict leak guard checks

## Local Development & Verification

```bash
# Install dependencies
npm install

# Sync live public GitHub metadata
npm run sync:github

# Run unit tests (Vitest)
npm test

# Type-check Astro & TypeScript
npm run check

# Build static site into dist/
npm run build

# Verify dist/ routes, SEO tags, internal links & security allowlist
npm run verify:dist

# Preview locally
npm run preview
```

## License

Licensed under the [MIT License](./LICENSE).
