import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

// --- 3.1 Jira JQL quoting, statusCategory, ADF preview, pagination, error propagation ---
test('buildJiraItemsJql uses statusCategory != Done and quotes reserved project keys', async () => {
  const { buildJiraItemsJql } = await import('../services/jira.js');
  const jql = buildJiraItemsJql('SOC, AS, IN, proj_2');
  assert.match(jql, /statusCategory != Done/);
  assert.doesNotMatch(jql, /status not in/i);
  assert.match(jql, /project in \("SOC", "AS", "IN", "PROJ_2"\)/);
});

test('getJiraItems paginates via nextPageToken, extracts rich ADF previews, and throws on API errors', async () => {
  const { getJiraItems } = await import('../services/jira.js');
  const origFetch = globalThis.fetch;
  const origEnv = { ...process.env };

  process.env.JIRA_HOST = 'example.atlassian.net';
  process.env.JIRA_EMAIL = 'dev@example.com';
  process.env.JIRA_API_TOKEN = 'test-token';
  process.env.JIRA_PROJECT_KEYS = 'ENG,AS';
  const emptyRepos = await mkdtemp(join(tmpdir(), 'bw-jira-repos-'));
  process.env.LOCAL_REPO_BASE = emptyRepos;

  try {
    const requestedUrls = [];
    globalThis.fetch = async (url) => {
      requestedUrls.push(String(url));
      if (!String(url).includes('nextPageToken=')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            nextPageToken: 'page-2-tok',
            isLast: false,
            issues: [
              {
                key: 'ENG-1',
                fields: {
                  summary: 'First ticket',
                  description: {
                    type: 'doc',
                    version: 1,
                    content: [
                      {
                        type: 'heading',
                        attrs: { level: 2 },
                        content: [{ type: 'text', text: 'Overview' }]
                      },
                      {
                        type: 'paragraph',
                        content: [
                          { type: 'mention', attrs: { text: '@alice' } },
                          { type: 'text', text: ' please check ' },
                          { type: 'inlineCard', attrs: { url: 'https://example.com/spec' } }
                        ]
                      }
                    ]
                  },
                  issuetype: { name: 'Bug' },
                  priority: { name: 'High' },
                  status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
                  labels: [],
                  created: '2026-12-01T00:00:00Z',
                  updated: '2026-12-02T00:00:00Z'
                }
              }
            ]
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          isLast: true,
          issues: [
            {
              key: 'AS-2',
              fields: {
                summary: 'Second page ticket',
                description: null,
                issuetype: { name: 'Task' },
                priority: { name: 'Medium' },
                status: { name: 'To Do', statusCategory: { key: 'new' } },
                labels: [],
                created: '2026-12-03T00:00:00Z',
                updated: '2026-12-04T00:00:00Z'
              }
            }
          ]
        })
      };
    };

    const items = await getJiraItems({ fresh: true });
    assert.equal(requestedUrls.length, 2);
    assert.match(requestedUrls[1], /nextPageToken=page-2-tok/);
    assert.equal(items.length, 2);
    assert.equal(items[0].key, 'ENG-1');
    assert.match(items[0].description, /Overview/);
    assert.match(items[0].description, /@alice/);
    assert.match(items[0].description, /https:\/\/example\.com\/spec/);
    assert.equal(items[1].key, 'AS-2');

    // API failure must throw instead of silently returning []
    globalThis.fetch = async () => ({
      ok: false,
      status: 401,
      json: async () => ({ errorMessages: ['Unauthorized'] })
    });
    await assert.rejects(() => getJiraItems({ fresh: true }), /Unauthorized|401/);
  } finally {
    globalThis.fetch = origFetch;
    for (const k of ['JIRA_HOST', 'JIRA_EMAIL', 'JIRA_API_TOKEN', 'JIRA_PROJECT_KEYS', 'LOCAL_REPO_BASE']) {
      if (origEnv[k] === undefined) delete process.env[k];
      else process.env[k] = origEnv[k];
    }
    await rm(emptyRepos, { recursive: true, force: true });
  }
});

// --- 3.2 Git porcelain -z parser handles spaces, unicode, and 2-token renames ---
test('parsePorcelainZ parses spaces, unicode, and two-token renames without double counting', async () => {
  const { parsePorcelainZ } = await import('../services/git.js');
  const raw = [
    ' M src/file with spaces.js',
    '?? docs/café notes.md',
    'R  src/new name.js',
    'src/old name.js',
    'C  src/copied.js',
    'src/original.js',
    ''
  ].join('\0');

  const files = parsePorcelainZ(raw);
  assert.deepEqual(files, [
    'src/file with spaces.js',
    'docs/café notes.md',
    'src/new name.js',
    'src/copied.js'
  ]);
});

// --- 3.3 Fork PR worktree creation fetches refs/pull/{prNumber}/head ---
test('createWorktree fetches refs/pull/{prNumber}/head when fork PR branch is absent from origin', async () => {
  const { createWorktree } = await import('../services/git.js');
  const tmp = await mkdtemp(join(tmpdir(), 'bw-fork-pr-'));
  const remoteDir = join(tmp, 'remote.git');
  const baseDir = join(tmp, 'dev');
  const repoDir = join(baseDir, 'app');
  await mkdir(baseDir, { recursive: true });

  // Build bare origin with main + refs/pull/77/head pointing to a fork-only commit
  execFileSync('git', ['init', '--bare', '-b', 'main', remoteDir], { stdio: 'ignore' });
  execFileSync('git', ['clone', remoteDir, repoDir], { stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  await writeFile(join(repoDir, 'base.txt'), 'base\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'base'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repoDir, stdio: 'ignore' });

  // Create a fork commit and push it only to refs/pull/77/head on remote
  execFileSync('git', ['checkout', '-b', 'tmp-fork'], { cwd: repoDir, stdio: 'ignore' });
  await writeFile(join(repoDir, 'fork-only.txt'), 'from fork\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'fork change'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['push', 'origin', 'HEAD:refs/pull/77/head'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['checkout', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['branch', '-D', 'tmp-fork'], { cwd: repoDir, stdio: 'ignore' });

  const prevBase = process.env.LOCAL_REPO_BASE;
  process.env.LOCAL_REPO_BASE = baseDir;
  try {
    const wtPath = await createWorktree('app', 'contributor-fix', { prNumber: 77 });
    const files = execFileSync('git', ['ls-files'], { cwd: wtPath, encoding: 'utf8' });
    assert.match(files, /fork-only\.txt/, 'expected worktree to contain commit from refs/pull/77/head');
  } finally {
    if (prevBase === undefined) delete process.env.LOCAL_REPO_BASE;
    else process.env.LOCAL_REPO_BASE = prevBase;
    await rm(tmp, { recursive: true, force: true });
  }
});

// --- 3.4 Symlink-safe Claude session matching ---
test('attachClaudeSessions matches worktree paths across symlinks via realpath', async () => {
  const { attachClaudeSessions } = await import('../services/claude.js');
  const tmp = await mkdtemp(join(tmpdir(), 'bw-symlink-'));
  const realWt = join(tmp, 'real-wt');
  const linkWt = join(tmp, 'link-wt');
  const projectsDir = join(tmp, 'claude-projects');
  const projDir = join(projectsDir, 'proj');
  await mkdir(realWt, { recursive: true });
  await mkdir(projDir, { recursive: true });
  await symlink(realWt, linkWt);

  const sid = '33333333-3333-4333-8333-333333333333';
  await writeFile(
    join(projDir, `${sid}.jsonl`),
    JSON.stringify({ type: 'user', cwd: realWt, message: { content: 'debug symlink match' } }) + '\n'
  );

  try {
    const [attached] = await attachClaudeSessions([{ path: linkWt, branch: 'feat', repoName: 'app' }], { projectsDir });
    assert.equal(attached.claudeSessions.length, 1);
    assert.equal(attached.claudeSessions[0].id, sid);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
