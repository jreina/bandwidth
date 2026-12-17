import simpleGit from 'simple-git';
import { spawn } from 'child_process';
import { join, resolve, sep } from 'path';
import { homedir } from 'os';
import { access, readdir, stat } from 'fs/promises';
import { createTtlCache, mapLimit } from './asyncUtils.js';

const GIT_CONCURRENCY = 8;
const branchesCache = createTtlCache(45_000);

function resolveBase() {
  const base = process.env.LOCAL_REPO_BASE || '~/development';
  return resolve(base.replace(/^~/, homedir()));
}

async function pathExists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function isStrictChild(parent, child) {
  const p = resolve(parent);
  const c = resolve(child);
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

async function getRepoPath(repoName) {
  if (typeof repoName !== 'string' || !repoName || repoName === '.' || repoName === '..' || /[/\\\0]/.test(repoName)) {
    throw new Error(`Invalid repo name: ${repoName}`);
  }
  const base = resolveBase();
  const repoPath = resolve(base, repoName);
  const repos = await listLocalRepos();
  if (!isStrictChild(base, repoPath) || !repos.includes(repoName)) {
    throw new Error(`Invalid repo name: ${repoName}`);
  }
  return repoPath;
}

const UNSAFE_BRANCH_RE = /[\u0000-\u0020\u007f~^:?*[\]\\]|\.\.|@\{|\/\//;

async function assertValidBranch(branch, git) {
  if (
    typeof branch !== 'string' ||
    !branch ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch.split('/').some(seg => !seg || seg === '.' || seg === '..' || seg.endsWith('.lock')) ||
    UNSAFE_BRANCH_RE.test(branch)
  ) {
    throw new Error(`Invalid branch name: ${branch}`);
  }
  if (git) {
    try {
      await git.raw(['check-ref-format', '--branch', branch]);
    } catch {
      throw new Error(`Invalid branch name: ${branch}`);
    }
  }
}

function getWorktreePath(repoName, branch) {
  const safeBranch = branch.replace(/\//g, '-');
  if (!safeBranch || safeBranch === '.' || safeBranch === '..') {
    throw new Error(`Invalid branch name: ${branch}`);
  }
  const wtRoot = resolve(resolveBase(), `${repoName}-worktrees`);
  const wtPath = resolve(wtRoot, safeBranch);
  if (!isStrictChild(wtRoot, wtPath)) {
    throw new Error(`Invalid branch name: ${branch}`);
  }
  return wtPath;
}

function parseWorktreeList(output) {
  const worktrees = [];
  const blocks = output.trim().split(/\n\n+/);
  for (const block of blocks) {
    const lines = block.trim().split('\n');
    const wt = {};
    for (const line of lines) {
      if (line.startsWith('worktree ')) wt.path = line.slice(9);
      else if (line.startsWith('HEAD ')) wt.head = line.slice(5);
      else if (line.startsWith('branch ')) wt.branch = line.slice(7).replace('refs/heads/', '');
      else if (line === 'bare') wt.bare = true;
    }
    if (wt.path && !wt.bare) worktrees.push(wt);
  }
  return worktrees;
}

export async function listWorktreePaths() {
  const base = resolveBase();
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const repos = new Set(await listLocalRepos());
  const repoNames = entries
    .filter(e => e.isDirectory() && e.name.endsWith('-worktrees'))
    .map(e => e.name.slice(0, -'-worktrees'.length))
    .filter(name => repos.has(name));

  const results = await mapLimit(repoNames, GIT_CONCURRENCY, async repoName => {
    const wts = await listWorktrees(repoName);
    return wts.map(wt => ({ ...wt, repoName }));
  });
  // The main repo checkout shows up in `git worktree list` too — filter it out
  // so only actual added worktrees (those under {repoName}-worktrees/) remain.
  return results.flat().filter(wt => {
    const wtRoot = resolve(base, `${wt.repoName}-worktrees`);
    return isStrictChild(wtRoot, wt.path);
  });
}

export async function listAllWorktrees() {
  const added = await listWorktreePaths();
  return mapLimit(added, GIT_CONCURRENCY, async wt => ({ ...wt, ...(await getWorktreeActivity(wt.path)) }));
}

// Parses `git status --porcelain -z` output into unquoted file paths.
// In -z format, renames/copies (X or Y is R/C) emit two NUL-separated tokens:
// "XY newpath\0oldpath\0" — skip the second token so files aren't double-counted.
export function parsePorcelainZ(output) {
  if (!output) return [];
  const tokens = output.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    files.push(entry.slice(3));
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
  }
  return files;
}

// Signals for "is this work in progress?": uncommitted changes, when they were
// last edited, and when the branch was last committed to.
async function getWorktreeActivity(worktreePath) {
  if (!(await pathExists(worktreePath))) return { dirtyCount: 0, lastCommitAt: null, lastEditAt: null };
  const git = simpleGit(worktreePath);
  const [status, lastCommit] = await Promise.all([
    git.raw(['status', '--porcelain', '-z']).catch(() => ''),
    git.raw(['log', '-1', '--format=%cI']).catch(() => '')
  ]);
  const changed = parsePorcelainZ(status);
  let lastEditMs = 0;
  for (const file of changed) {
    try {
      const s = await stat(join(worktreePath, file));
      lastEditMs = Math.max(lastEditMs, s.mtimeMs);
    } catch {}
  }
  return {
    dirtyCount: changed.length,
    lastCommitAt: lastCommit.trim() || null,
    lastEditAt: lastEditMs ? new Date(lastEditMs).toISOString() : null
  };
}

export async function listWorktrees(repoName) {
  const repoPath = await getRepoPath(repoName);
  try {
    const git = simpleGit(repoPath);
    const output = await git.raw(['worktree', 'list', '--porcelain']);
    return parseWorktreeList(output);
  } catch {
    return [];
  }
}

export async function createWorktree(repoName, branch, { prNumber } = {}) {
  const repoPath = await getRepoPath(repoName);
  const git = simpleGit(repoPath);
  await assertValidBranch(branch, git);
  const worktreePath = getWorktreePath(repoName, branch);

  // Fetch only the requested branch (no tags) instead of downloading all refs
  try {
    await git.raw(['fetch', '--no-tags', 'origin', branch]);
  } catch {}

  const hasLocal = (await git.raw(['branch', '--list', '--', branch])).trim().length > 0;
  const hasRemote = (await git.raw(['branch', '-r', '--list', '--', `origin/${branch}`])).trim().length > 0;

  if (hasLocal) {
    await git.raw(['worktree', 'add', worktreePath, branch]);
  } else if (hasRemote) {
    await git.raw(['worktree', 'add', '--track', '-b', branch, worktreePath, `origin/${branch}`]);
  } else {
    // Fork PRs don't have a branch under origin/{branch}; fetch refs/pull/{n}/head
    let fetchedPrHead = false;
    if (Number.isInteger(prNumber) && prNumber > 0) {
      try {
        await git.raw(['fetch', '--no-tags', 'origin', `refs/pull/${prNumber}/head`]);
        fetchedPrHead = true;
      } catch {}
    }
    if (fetchedPrHead) {
      await git.raw(['worktree', 'add', '-b', branch, worktreePath, 'FETCH_HEAD']);
    } else {
      await git.raw(['worktree', 'add', '-b', branch, worktreePath]);
    }
  }
  branchesCache.invalidate();
  return worktreePath;
}

export async function listLocalRepos() {
  const base = resolveBase();
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = entries
    .filter(e => e.isDirectory() && !e.name.endsWith('-worktrees'))
    .map(e => e.name);
  const checked = await mapLimit(candidates, GIT_CONCURRENCY, async name => (
    (await pathExists(join(base, name, '.git'))) ? name : null
  ));
  return checked.filter(Boolean);
}

export async function listAllBranchesAcrossRepos({ fresh = false } = {}) {
  const base = resolveBase();
  return branchesCache.get(base, async () => {
    const repos = await listLocalRepos();
    const result = {};
    await mapLimit(repos, GIT_CONCURRENCY, async repoName => {
      const repoPath = resolve(base, repoName);
      try {
        const git = simpleGit(repoPath);
        const out = await git.raw([
          'for-each-ref',
          '--format=%(refname:short)',
          'refs/heads/',
          'refs/remotes/origin/'
        ]);
        const branches = new Set();
        for (const raw of out.trim().split('\n')) {
          const name = raw.trim();
          if (!name || name.endsWith('/HEAD')) continue;
          branches.add(name.replace(/^origin\//, ''));
        }
        result[repoName] = [...branches];
      } catch {
        result[repoName] = [];
      }
    });
    return result;
  }, { fresh });
}

export async function removeWorktree(repoName, branch) {
  const repoPath = await getRepoPath(repoName);
  const git = simpleGit(repoPath);
  await assertValidBranch(branch, git);
  const worktreePath = getWorktreePath(repoName, branch);
  await git.raw(['worktree', 'remove', '--force', '--', worktreePath]);
  branchesCache.invalidate();
}

export async function openInCode(worktreePath) {
  if (typeof worktreePath !== 'string' || !worktreePath) {
    throw new Error('Worktree not found');
  }
  const known = await listWorktreePaths();
  const match = known.find(wt => wt.path === worktreePath);
  if (!match || !(await pathExists(match.path))) {
    throw new Error('Worktree not found');
  }
  // Use `open -a` so Launch Services starts VS Code with the user's login env,
  // not the dev server's (which has nvm shims / a modified PATH).
  const child = spawn('open', ['-a', 'Visual Studio Code', match.path], {
    detached: true,
    stdio: 'ignore',
    env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
  });
  child.unref();
}
