import rawGithubData from '../data/github-repos.json';

export interface SyncedGitHubRepo {
  name: string;
  description: string;
  html_url: string;
  language: string | null;
  topics: string[];
  stargazers_count: number;
  forks_count: number;
  pushed_at: string | null;
  default_branch: string;
}

export interface SyncedGitHubSnapshot {
  owner: string;
  synced_at: string;
  source: string;
  count: number;
  repos: SyncedGitHubRepo[];
}

export const githubSnapshot: SyncedGitHubSnapshot = rawGithubData as SyncedGitHubSnapshot;

const repoMap = new Map<string, SyncedGitHubRepo>(
  githubSnapshot.repos.map((repo) => [repo.name, repo])
);

export function getSyncedRepo(repoName: string): SyncedGitHubRepo | undefined {
  return repoMap.get(repoName);
}

export function formatShortDate(isoDate: string | null | undefined): string {
  if (!isoDate) return 'Active';
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) return 'Active';
  return parsed.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}
