#!/usr/bin/env node
/**
 * Syncs public, non-fork, non-archived repository metadata from the GitHub REST API
 * into src/data/github-repos.json for static site generation.
 *
 * Falls back gracefully to the existing committed src/data/github-repos.json
 * if offline or rate-limited so local builds and PR checks never break.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OWNER = 'nthihongphuc';
const EXCLUDED_REPOS = new Set(['nthihongphuc', 'nthihongphuc.github.io']);
const API_URL = `https://api.github.com/users/${OWNER}/repos?per_page=100&type=owner`;

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = resolve(__dirname, '..', 'src', 'data', 'github-repos.json');

/**
 * Normalize a raw GitHub repository payload to the safe public schema.
 */
function normalizeRepo(repo) {
  return {
    name: String(repo.name),
    description: typeof repo.description === 'string' ? repo.description : '',
    html_url: String(repo.html_url),
    language: typeof repo.language === 'string' ? repo.language : null,
    topics: Array.isArray(repo.topics)
      ? repo.topics.map((t) => String(t)).sort()
      : [],
    stargazers_count: Number(repo.stargazers_count ?? 0),
    forks_count: Number(repo.forks_count ?? 0),
    pushed_at: typeof repo.pushed_at === 'string' ? repo.pushed_at : null,
    default_branch: typeof repo.default_branch === 'string' ? repo.default_branch : 'main',
  };
}

function validateFallback() {
  if (!existsSync(OUTPUT_PATH)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(OUTPUT_PATH, 'utf8'));
    if (parsed && Array.isArray(parsed.repos)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

async function main() {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'nthihongphuc-portfolio-sync',
    'X-GitHub-Api-Version': '2022-11-28',
  };

  const token = process.env.GITHUB_TOKEN?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {
    const response = await fetch(API_URL, {
      headers,
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      throw new Error(`GitHub API responded with HTTP ${response.status} ${response.statusText}`);
    }

    const rawRepos = await response.json();
    if (!Array.isArray(rawRepos)) {
      throw new Error('Unexpected GitHub API payload: expected JSON array');
    }

    const filtered = rawRepos
      .filter(
        (repo) =>
          repo &&
          repo.private === false &&
          repo.fork === false &&
          repo.archived === false &&
          typeof repo.name === 'string' &&
          !EXCLUDED_REPOS.has(repo.name)
      )
      .map(normalizeRepo)
      .sort((a, b) => {
        const timeA = a.pushed_at ? Date.parse(a.pushed_at) : 0;
        const timeB = b.pushed_at ? Date.parse(b.pushed_at) : 0;
        if (timeB !== timeA) return timeB - timeA;
        return a.name.localeCompare(b.name);
      });

    const payload = {
      owner: OWNER,
      synced_at: new Date().toISOString(),
      source: 'github-api',
      count: filtered.length,
      repos: filtered,
    };

    mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
    writeFileSync(OUTPUT_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

    console.log(
      `[sync-github] Synced ${filtered.length} public active repo(s) for @${OWNER} -> src/data/github-repos.json`
    );
    for (const r of filtered) {
      console.log(
        `  - ${r.name} (${r.language ?? 'N/A'}, ★${r.stargazers_count}, pushed ${r.pushed_at ?? 'unknown'})`
      );
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const fallback = validateFallback();
    if (fallback) {
      console.warn(
        `[sync-github] WARN: Live sync failed (${reason}). Using committed fallback (${fallback.repos.length} repos, synced_at=${fallback.synced_at ?? 'unknown'}).`
      );
      process.exit(0);
    }
    console.error(`[sync-github] ERROR: Live sync failed (${reason}) and no valid fallback exists.`);
    process.exit(1);
  }
}

await main();
