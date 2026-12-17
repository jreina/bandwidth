import { spawn } from 'child_process';
import { createTtlCache } from './asyncUtils.js';

const GH_TIMEOUT_MS = 20_000;
const githubCache = createTtlCache(20_000);

const GITHUB_ITEMS_QUERY = `
query($includeIssues: Boolean!) {
  reviewPRs: search(query: "is:pr state:open review-requested:@me", type: ISSUE, first: 50) {
    nodes { ...PrFields }
  }
  myPRs: search(query: "is:pr state:open author:@me", type: ISSUE, first: 50) {
    nodes { ...PrFields }
  }
  assignedIssues: search(query: "is:issue state:open assignee:@me", type: ISSUE, first: 50) @include(if: $includeIssues) {
    nodes {
      ... on Issue {
        number
        title
        body
        url
        createdAt
        updatedAt
        repository {
          name
          nameWithOwner
          owner { login }
        }
        labels(first: 20) {
          nodes { name }
        }
      }
    }
  }
}

fragment PrFields on PullRequest {
  number
  title
  body
  url
  createdAt
  updatedAt
  isDraft
  headRefName
  additions
  deletions
  mergeable
  reviewDecision
  author { login }
  repository {
    name
    nameWithOwner
    owner { login }
  }
  commits(last: 1) {
    nodes {
      commit {
        statusCheckRollup { state }
      }
    }
  }
}
`;

function ghGraphQL(query, variables = {}) {
  return new Promise((resolve, reject) => {
    const args = ['api', 'graphql', '-f', `query=${query}`];
    for (const [key, val] of Object.entries(variables)) {
      args.push('-F', `${key}=${val}`);
    }
    const child = spawn('gh', args);
    let stdout = '', stderr = '', settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error(`gh api graphql timed out after ${GH_TIMEOUT_MS / 1000}s`));
    }, GH_TIMEOUT_MS);

    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('close', code => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new Error(stderr.trim() || `gh api graphql exited with code ${code}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        if (parsed.errors?.length && !parsed.data) {
          reject(new Error(parsed.errors.map(e => e.message).join('; ')));
          return;
        }
        resolve(parsed.data);
      } catch {
        reject(new Error('Failed to parse gh api graphql response'));
      }
    });
    child.on('error', err => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function inferCategoryFromLabels(labels) {
  if (labels.some(l => l.includes('bug') || l.includes('fix'))) return 'bug';
  if (labels.some(l => l.includes('doc'))) return 'docs';
  return 'task';
}

function mapRollupState(state) {
  if (state === 'FAILURE' || state === 'ERROR') return 'failing';
  if (state === 'PENDING' || state === 'EXPECTED') return 'pending';
  if (state === 'SUCCESS') return 'passing';
  return null;
}

const AUTHORED_SUBTITLES = {
  'draft': 'Your draft PR',
  'changes-requested': 'Changes requested',
  'approved': 'Approved',
  'awaiting-review': 'Awaiting review'
};

export function mapGitHubGraphQLResponse(data) {
  const items = [];
  const reviewNodes = (data?.reviewPRs?.nodes ?? []).filter(n => n?.url);
  const myNodes = (data?.myPRs?.nodes ?? []).filter(n => n?.url);
  const issueNodes = (data?.assignedIssues?.nodes ?? []).filter(n => n?.url);

  const seen = new Set();
  const prEntries = [];
  for (const pr of reviewNodes) {
    if (seen.has(pr.url)) continue;
    seen.add(pr.url);
    prEntries.push({ pr, isReviewer: true });
  }
  for (const pr of myNodes) {
    if (seen.has(pr.url)) continue;
    seen.add(pr.url);
    prEntries.push({ pr, isReviewer: false });
  }

  for (const { pr, isReviewer } of prEntries) {
    const owner = pr.repository?.owner?.login;
    const repo = pr.repository?.name;
    if (!owner || !repo) continue;
    const changes = (pr.additions || 0) + (pr.deletions || 0);
    const prState = isReviewer ? null
      : pr.isDraft ? 'draft'
      : pr.reviewDecision === 'CHANGES_REQUESTED' ? 'changes-requested'
      : pr.reviewDecision === 'APPROVED' ? 'approved'
      : 'awaiting-review';
    const rollupState = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
    const checks = isReviewer ? null : mapRollupState(rollupState);

    items.push({
      id: `github-pr-${owner}-${repo}-${pr.number}`,
      title: pr.title,
      description: (pr.body || '').slice(0, 200),
      url: pr.url,
      source: 'github-pr',
      category: 'code-review',
      effort: changes < 100 ? 'small' : changes < 500 ? 'medium' : 'large',
      repo: pr.repository.nameWithOwner || `${owner}/${repo}`,
      repoName: repo,
      branch: pr.headRefName,
      number: pr.number,
      author: pr.author?.login,
      role: isReviewer ? 'reviewer' : 'author',
      prState,
      checks,
      conflicts: pr.mergeable === 'CONFLICTING',
      subtitle: isReviewer ? 'Review requested' : AUTHORED_SUBTITLES[prState],
      createdAt: pr.createdAt,
      updatedAt: pr.updatedAt
    });
  }

  for (const issue of issueNodes) {
    const owner = issue.repository?.owner?.login;
    const repo = issue.repository?.name;
    if (!owner || !repo) continue;
    const labels = (issue.labels?.nodes ?? []).map(l => l.name.toLowerCase());
    items.push({
      id: `github-issue-${owner}-${repo}-${issue.number}`,
      title: issue.title,
      description: (issue.body || '').slice(0, 200),
      url: issue.url,
      source: 'github-issue',
      category: inferCategoryFromLabels(labels),
      effort: 'medium',
      repo: issue.repository.nameWithOwner || `${owner}/${repo}`,
      repoName: repo,
      branch: null,
      number: issue.number,
      createdAt: issue.createdAt,
      updatedAt: issue.updatedAt
    });
  }

  return items;
}

export async function getGitHubItems({ fresh = false } = {}) {
  const includeIssues = process.env.GITHUB_INCLUDE_ISSUES !== 'false';
  return githubCache.get(
    `items:${includeIssues}`,
    async () => mapGitHubGraphQLResponse(await ghGraphQL(GITHUB_ITEMS_QUERY, { includeIssues })),
    { fresh }
  );
}
