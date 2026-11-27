#!/usr/bin/env node
/**
 * Post-build static output verification for dist/.
 *
 * Verifies:
 * 1. All required routes, sitemap, and robots.txt exist in dist/.
 * 2. Every HTML page contains non-empty <title>, <meta name="description">, and canonical URL.
 * 3. Every internal link (href="/...") resolves to a real file in dist/.
 * 4. Zero RFC 1918 private IPv4 addresses appear anywhere in dist/.
 * 5. Every github.com/nthihongphuc/<repo> link and synced metadata entry strictly
 *    belongs to the public portfolio allowlist (preventing private repo leakage).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');
const DIST_DIR = resolve(ROOT_DIR, 'dist');
const SYNCED_JSON_PATH = resolve(ROOT_DIR, 'src', 'data', 'github-repos.json');

const PUBLIC_REPO_ALLOWLIST = new Set([
  'nthihongphuc',
  'nthihongphuc.github.io',
  'pg-ha-pitr-observability-lab',
  'dataops-cdc-platform-blueprint',
  'mssql-to-pg-parity-kit',
  'mssql-wave-migration-kit',
  'db-ops-automation-airflow',
  'oracle-dba-security-tuning-lab',
]);

const REQUIRED_DIST_FILES = [
  'index.html',
  'about/index.html',
  'projects/index.html',
  'projects/pg-ha-pitr-observability-lab/index.html',
  'projects/dataops-cdc-platform-blueprint/index.html',
  'projects/mssql-to-pg-parity-kit/index.html',
  'projects/mssql-wave-migration-kit/index.html',
  'projects/db-ops-automation-airflow/index.html',
  'projects/oracle-dba-security-tuning-lab/index.html',
  'labs/index.html',
  'benchmarks/index.html',
  'blog/index.html',
  'blog/pg16-ha-pitr-and-pg-rewind-internals/index.html',
  'blog/realtime-cdc-postgresql-debezium-clickhouse-dbt/index.html',
  'blog/zero-downtime-postgresql-ddl-linting/index.html',
  'blog/oracle-23ai-vpd-shared-pool-and-oltp-locking/index.html',
  'roadmap/index.html',
  'robots.txt',
  'favicon.svg',
  'sitemap-index.xml',
];

function walkFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkFiles(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

function isPrivateIpv4(candidate) {
  const parts = candidate.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function internalTargetExists(href) {
  const cleanPath = href.split('#')[0].split('?')[0];
  if (!cleanPath || cleanPath === '/') {
    return existsSync(join(DIST_DIR, 'index.html'));
  }
  const trimmed = cleanPath.replace(/^\/+/, '').replace(/\/+$/, '');
  const candidates = [
    join(DIST_DIR, trimmed),
    join(DIST_DIR, trimmed, 'index.html'),
    join(DIST_DIR, `${trimmed}.html`),
  ];
  return candidates.some((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

function main() {
  const errors = [];

  if (!existsSync(DIST_DIR)) {
    console.error('[verify-dist] ERROR: dist/ directory does not exist. Run npm run build first.');
    process.exit(1);
  }

  // 1. Verify required routes and static files exist
  for (const relPath of REQUIRED_DIST_FILES) {
    const fullPath = join(DIST_DIR, relPath);
    if (!existsSync(fullPath)) {
      errors.push(`Missing required dist artifact: ${relPath}`);
    }
  }

  // 2. Verify synced GitHub JSON contains only public allowlisted repos
  if (!existsSync(SYNCED_JSON_PATH)) {
    errors.push('Missing src/data/github-repos.json');
  } else {
    const synced = JSON.parse(readFileSync(SYNCED_JSON_PATH, 'utf8'));
    if (!Array.isArray(synced.repos) || synced.repos.length === 0) {
      errors.push('src/data/github-repos.json has no repos');
    } else {
      for (const repo of synced.repos) {
        if (!PUBLIC_REPO_ALLOWLIST.has(repo.name)) {
          errors.push(`Unexpected or non-allowlisted repo in github-repos.json: ${repo.name}`);
        }
      }
    }
  }

  // 3. Scan every rendered HTML page in dist/
  const allFiles = walkFiles(DIST_DIR);
  const htmlFiles = allFiles.filter((file) => file.endsWith('.html'));
  let checkedInternalLinks = 0;

  const ipv4Regex = /(?<![A-Za-z0-9.])(\d{1,3}(?:\.\d{1,3}){3})(?![A-Za-z0-9.])/g;
  const ghRepoRegex = /github\.com\/nthihongphuc\/([A-Za-z0-9_.-]+)/g;
  const hrefRegex = /href="(\/[^"]*)"/g;

  for (const file of htmlFiles) {
    const rel = relative(DIST_DIR, file).replaceAll('\\', '/');
    const html = readFileSync(file, 'utf8');

    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    if (!titleMatch || !titleMatch[1].trim()) {
      errors.push(`${rel}: Missing or empty <title> tag`);
    }

    const descMatch = html.match(/<meta\s+name="description"\s+content="([^"]+)"/i);
    if (!descMatch || !descMatch[1].trim()) {
      errors.push(`${rel}: Missing or empty <meta name="description"> tag`);
    }

    const canonicalMatch = html.match(
      /<link\s+rel="canonical"\s+href="https:\/\/nthihongphuc\.github\.io[^"]*"/i
    );
    if (!canonicalMatch) {
      errors.push(`${rel}: Missing valid <link rel="canonical"> tag`);
    }

    // Internal link integrity
    for (const match of html.matchAll(hrefRegex)) {
      const target = match[1];
      if (target.startsWith('//')) continue;
      checkedInternalLinks += 1;
      if (!internalTargetExists(target)) {
        errors.push(`${rel}: Broken internal link href="${target}"`);
      }
    }

    // RFC 1918 private IP check
    for (const match of html.matchAll(ipv4Regex)) {
      if (isPrivateIpv4(match[1])) {
        errors.push(`${rel}: Detected private RFC 1918 IPv4 address ${match[1]}`);
      }
    }

    // GitHub public repo allowlist check
    for (const match of html.matchAll(ghRepoRegex)) {
      const repoSlug = match[1].replace(/[.,;:'")]+$/, '');
      if (!PUBLIC_REPO_ALLOWLIST.has(repoSlug)) {
        errors.push(`${rel}: Reference to non-allowlisted GitHub repository "${repoSlug}"`);
      }
    }
  }

  if (errors.length > 0) {
    console.error(`[verify-dist] FAIL (${errors.length} issue(s) across ${htmlFiles.length} HTML pages):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `[verify-dist] PASS: ${htmlFiles.length} HTML pages verified, ${REQUIRED_DIST_FILES.length}/${REQUIRED_DIST_FILES.length} required artifacts present, ${checkedInternalLinks} internal links valid, 0 private IPs, 0 non-allowlisted repo references.`
  );
}

main();
