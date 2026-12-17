import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// --- 2.1 TTL cache + in-flight coalescing + bounded concurrency ---
test('createTtlCache coalesces concurrent callers, caches within TTL, and bypasses on fresh', async () => {
  const { createTtlCache } = await import('../services/asyncUtils.js');
  const cache = createTtlCache(10_000);
  let calls = 0;
  const loader = async () => {
    calls++;
    await new Promise(r => setTimeout(r, 20));
    return { n: calls };
  };

  // Two concurrent calls coalesce into 1 execution
  const [a, b] = await Promise.all([cache.get('k', loader), cache.get('k', loader)]);
  assert.equal(calls, 1);
  assert.deepEqual(a, { n: 1 });
  assert.deepEqual(b, { n: 1 });

  // Cached hit does not re-run loader
  const c = await cache.get('k', loader);
  assert.equal(calls, 1);
  assert.deepEqual(c, { n: 1 });

  // fresh: true bypasses cache
  const d = await cache.get('k', loader, { fresh: true });
  assert.equal(calls, 2);
  assert.deepEqual(d, { n: 2 });

  // invalidate clears cache
  cache.invalidate('k');
  const e = await cache.get('k', loader);
  assert.equal(calls, 3);
  assert.deepEqual(e, { n: 3 });
});

test('mapLimit bounds concurrency and preserves input order', async () => {
  const { mapLimit } = await import('../services/asyncUtils.js');
  let active = 0;
  let peak = 0;
  const items = [1, 2, 3, 4, 5, 6, 7, 8];
  const out = await mapLimit(items, 3, async x => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 15));
    active--;
    return x * 10;
  });
  assert.ok(peak <= 3, `expected peak concurrency <= 3, got ${peak}`);
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70, 80]);
});

// --- 2.2 GitHub GraphQL single-query mapper ---
test('mapGitHubGraphQLResponse maps review PRs, authored PRs, CI rollup, conflicts, and issues', async () => {
  const { mapGitHubGraphQLResponse } = await import('../services/github.js');
  const sample = {
    reviewPRs: {
      nodes: [
        {
          number: 12,
          title: 'Add metrics endpoint',
          body: 'Detailed PR body',
          url: 'https://github.com/acme/api/pull/12',
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
          isDraft: false,
          headRefName: 'feat/metrics',
          additions: 40,
          deletions: 10,
          mergeable: 'MERGEABLE',
          reviewDecision: 'REVIEW_REQUIRED',
          author: { login: 'teammate' },
          repository: { name: 'api', nameWithOwner: 'acme/api', owner: { login: 'acme' } },
          commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }
        }
      ]
    },
    myPRs: {
      nodes: [
        // Duplicate of reviewPR should be skipped (reviewer role takes precedence)
        {
          number: 12,
          title: 'Add metrics endpoint',
          body: 'Detailed PR body',
          url: 'https://github.com/acme/api/pull/12',
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
          isDraft: false,
          headRefName: 'feat/metrics',
          additions: 40,
          deletions: 10,
          mergeable: 'MERGEABLE',
          reviewDecision: 'REVIEW_REQUIRED',
          author: { login: 'me' },
          repository: { name: 'api', nameWithOwner: 'acme/api', owner: { login: 'acme' } },
          commits: { nodes: [] }
        },
        {
          number: 99,
          title: 'Refactor auth flow',
          body: 'Auth cleanup',
          url: 'https://github.com/acme/web/pull/99',
          createdAt: '2026-12-03T00:00:00Z',
          updatedAt: '2026-12-04T00:00:00Z',
          isDraft: false,
          headRefName: 'refactor/auth',
          additions: 350,
          deletions: 200,
          mergeable: 'CONFLICTING',
          reviewDecision: 'CHANGES_REQUESTED',
          author: { login: 'me' },
          repository: { name: 'web', nameWithOwner: 'acme/web', owner: { login: 'acme' } },
          commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] }
        },
        {
          number: 100,
          title: 'Ship ready feature',
          body: null,
          url: 'https://github.com/acme/web/pull/100',
          createdAt: '2026-12-05T00:00:00Z',
          updatedAt: '2026-12-06T00:00:00Z',
          isDraft: false,
          headRefName: 'feat/ready',
          additions: 120,
          deletions: 30,
          mergeable: 'MERGEABLE',
          reviewDecision: 'APPROVED',
          author: { login: 'me' },
          repository: { name: 'web', nameWithOwner: 'acme/web', owner: { login: 'acme' } },
          commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] }
        }
      ]
    },
    assignedIssues: {
      nodes: [
        {
          number: 5,
          title: 'Fix crash on login',
          body: 'Steps to reproduce',
          url: 'https://github.com/acme/web/issues/5',
          createdAt: '2026-12-01T00:00:00Z',
          updatedAt: '2026-12-02T00:00:00Z',
          repository: { name: 'web', nameWithOwner: 'acme/web', owner: { login: 'acme' } },
          labels: { nodes: [{ name: 'bug' }] }
        }
      ]
    }
  };

  const items = mapGitHubGraphQLResponse(sample);
  assert.equal(items.length, 4);

  const review = items.find(i => i.id === 'github-pr-acme-api-12');
  assert.equal(review.role, 'reviewer');
  assert.equal(review.prState, null);
  assert.equal(review.checks, null);
  assert.equal(review.effort, 'small');
  assert.equal(review.subtitle, 'Review requested');

  const authored = items.find(i => i.id === 'github-pr-acme-web-99');
  assert.equal(authored.role, 'author');
  assert.equal(authored.prState, 'changes-requested');
  assert.equal(authored.checks, 'failing');
  assert.equal(authored.conflicts, true);
  assert.equal(authored.effort, 'large');
  assert.equal(authored.branch, 'refactor/auth');

  const approved = items.find(i => i.id === 'github-pr-acme-web-100');
  assert.equal(approved.prState, 'approved');
  assert.equal(approved.checks, 'pending');
  assert.equal(approved.effort, 'medium');

  const issue = items.find(i => i.id === 'github-issue-acme-web-5');
  assert.equal(issue.source, 'github-issue');
  assert.equal(issue.category, 'bug');
});

// --- 2.3 Claude transcript reader: single-FD read, cache eviction, direct UUID lookup ---
test('claude listSessions evicts deleted files from cache and findSessionById resolves a single UUID', async () => {
  const { listSessions, findSessionById, getSessionCacheSize } = await import('../services/claude.js');
  const projectsDir = await mkdtemp(join(tmpdir(), 'bw-claude-proj-'));
  const projA = join(projectsDir, '-tmp-repo-a');
  await mkdir(projA, { recursive: true });

  const id1 = '11111111-1111-4111-8111-111111111111';
  const id2 = '22222222-2222-4222-8222-222222222222';
  const f1 = join(projA, `${id1}.jsonl`);
  const f2 = join(projA, `${id2}.jsonl`);

  const line = (cwd, text, title) => [
    JSON.stringify({ type: 'user', cwd, message: { content: text } }),
    JSON.stringify({ type: 'custom-title', customTitle: title })
  ].join('\n') + '\n';

  await writeFile(f1, line('/tmp/wt-1', 'first prompt', 'Session One'));
  await writeFile(f2, line('/tmp/wt-2', 'second prompt', 'Session Two'));

  try {
    const first = await listSessions(projectsDir);
    assert.equal(first.length, 2);
    const sizeBefore = getSessionCacheSize();
    assert.ok(sizeBefore >= 2);

    // Direct lookup by UUID
    const found = await findSessionById(id2, projectsDir);
    assert.equal(found?.id, id2);
    assert.equal(found?.title, 'Session Two');

    // Delete f1 and re-list -> deleted file must be evicted from cache
    await rm(f1);
    const second = await listSessions(projectsDir);
    assert.equal(second.length, 1);
    assert.equal(second[0].id, id2);
    assert.ok(getSessionCacheSize() < sizeBefore, 'expected deleted file to be evicted from session cache');
  } finally {
    await rm(projectsDir, { recursive: true, force: true });
  }
});
