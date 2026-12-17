import { readdir, stat, open, mkdir, writeFile, chmod, unlink, access, realpath } from 'fs/promises';
import { existsSync } from 'fs';
import { join, basename, dirname, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { execFile, spawn } from 'child_process';
import { listWorktreePaths } from './git.js';
import { buildTaskBrief, sessionName } from './taskBrief.js';
import { mapLimit } from './asyncUtils.js';

// Claude Code writes one JSONL transcript per session under
// ~/.claude/projects/{encoded-cwd}/{sessionId}.jsonl. Each entry carries the cwd,
// and the file accumulates title entries ("ai-title", "custom-title") over time.
const PROJECTS_DIR = join(homedir(), '.claude', 'projects');
// Transcripts can be many MB — read only the head (for cwd / first prompt) and
// the tail (for latest title / last prompt)
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_SEG_RE = /^[A-Za-z0-9._-]+$/;
const VALID_ROLES = new Set(['author', 'reviewer']);
const BRIEF_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// Briefs live next to the personal state file (gitignored), not in the worktree
const BRIEFS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../data/briefs');

const SESSION_READ_CONCURRENCY = 12;
const EXEC_TIMEOUT_MS = 5_000;
const cache = new Map(); // file → { mtimeMs, size, session }

export function getSessionCacheSize() {
  return cache.size;
}

async function readHeadAndTail(file, size) {
  const fh = await open(file, 'r');
  try {
    const headLen = Math.min(size, HEAD_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const { bytesRead: headRead } = await fh.read(headBuf, 0, headLen, 0);
    const headText = headBuf.toString('utf8', 0, headRead);

    const tailStart = Math.max(0, size - TAIL_BYTES);
    if (size <= HEAD_BYTES) {
      return { headText, tailText: headText, tailStart: 0 };
    }
    const tailLen = size - tailStart;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const { bytesRead: tailRead } = await fh.read(tailBuf, 0, tailLen, tailStart);
    return { headText, tailText: tailBuf.toString('utf8', 0, tailRead), tailStart };
  } finally {
    await fh.close();
  }
}

function parseLines(text, { dropFirst = false, dropLast = false } = {}) {
  const lines = text.split('\n');
  if (dropFirst) lines.shift(); // partial line from reading mid-file
  if (dropLast) lines.pop();
  return lines.flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

// A prompt the user actually typed — not tool results, slash-command wrappers or meta entries
function promptText(entry) {
  if (entry.type !== 'user' || entry.isMeta || entry.isSidechain) return null;
  const content = entry.message?.content;
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter(p => p.type === 'text').map(p => p.text).join('\n')
      : '';
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('<')) return null;
  return trimmed.slice(0, 200);
}

function shellQuote(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

async function readSession(file) {
  const { mtimeMs, size } = await stat(file);
  const cached = cache.get(file);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.session;

  const { headText, tailText, tailStart } = await readHeadAndTail(file, size);
  const head = parseLines(headText, { dropLast: size > HEAD_BYTES });
  const tail = parseLines(tailText, { dropFirst: tailStart > 0 });

  const cwd = head.find(e => e.cwd)?.cwd ?? tail.find(e => e.cwd)?.cwd ?? null;
  let customTitle = null, aiTitle = null, lastPrompt = null;
  for (const entry of tail) {
    if (entry.type === 'custom-title') customTitle = entry.customTitle;
    else if (entry.type === 'ai-title') aiTitle = entry.aiTitle;
    lastPrompt = promptText(entry) ?? lastPrompt;
  }
  const firstPrompt = head.map(promptText).find(Boolean) ?? null;

  const id = basename(file, '.jsonl');
  if (!SESSION_ID_RE.test(id)) return null;
  const title = customTitle || aiTitle || firstPrompt;
  // Sessions with nothing typed in them (e.g. just /login) aren't worth listing
  const session = cwd && title ? {
    id,
    cwd,
    title,
    lastPrompt: lastPrompt ?? firstPrompt,
    lastActiveAt: new Date(mtimeMs).toISOString(),
    resumeCommand: `cd ${shellQuote(cwd)} && claude --resume ${shellQuote(id)}`
  } : null;
  cache.set(file, { mtimeMs, size, session });
  return session;
}

export async function listSessions(projectsDir = PROJECTS_DIR) {
  let projects;
  try {
    projects = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = (await mapLimit(projects.filter(p => p.isDirectory()), SESSION_READ_CONCURRENCY, async p => {
    const dir = join(projectsDir, p.name);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    return entries
      .filter(e => e.isFile() && e.name.endsWith('.jsonl') && SESSION_ID_RE.test(basename(e.name, '.jsonl')))
      .map(e => join(dir, e.name));
  })).flat();

  // Evict cache entries under projectsDir for transcripts that were deleted
  const present = new Set(files);
  const prefix = resolve(projectsDir) + sep;
  for (const cachedFile of cache.keys()) {
    if (cachedFile.startsWith(prefix) && !present.has(cachedFile)) {
      cache.delete(cachedFile);
    }
  }

  const sessions = await mapLimit(files, SESSION_READ_CONCURRENCY, f => readSession(f).catch(() => null));
  return sessions.filter(Boolean);
}

export async function findSessionById(sessionId, projectsDir = PROJECTS_DIR) {
  if (!SESSION_ID_RE.test(sessionId)) return null;
  let projects;
  try {
    projects = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const filename = `${sessionId}.jsonl`;
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const candidate = join(projectsDir, p.name, filename);
    try {
      await access(candidate);
      return await readSession(candidate);
    } catch {}
  }
  return null;
}

function execOutput(cmd, args) {
  // lsof exits 1 when any pid has vanished but still prints the rest, so keep stdout on failure
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS }, (_err, stdout) => resolve(stdout || ''));
  });
}

// Working directories of every running `claude` process
async function runningClaudeCwds() {
  const ps = await execOutput('ps', ['-axo', 'pid=,comm=']);
  const pids = ps.split('\n')
    .map(line => line.trim().match(/^(\d+)\s+(.+)$/))
    .filter(m => m && basename(m[2]) === 'claude')
    .map(m => m[1]);
  if (pids.length === 0) return [];
  const out = await execOutput('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn']);
  return out.split('\n').filter(l => l.startsWith('n')).map(l => l.slice(1));
}

async function normalizePath(p) {
  try {
    return await realpath(p);
  } catch {
    return resolve(p);
  }
}

export async function attachClaudeSessions(worktrees, { projectsDir = PROJECTS_DIR } = {}) {
  const [sessions, running] = await Promise.all([
    listSessions(projectsDir).catch(() => []),
    runningClaudeCwds().catch(() => [])
  ]);

  // Normalize paths via realpath so symlinks (e.g. /var -> /private/var on macOS) match cleanly
  const [normSessions, normRunning, normWorktreePaths] = await Promise.all([
    Promise.all(sessions.map(async s => ({ session: s, normCwd: await normalizePath(s.cwd) }))),
    Promise.all(running.map(normalizePath)),
    Promise.all(worktrees.map(wt => normalizePath(wt.path)))
  ]);

  return worktrees.map((wt, idx) => {
    const wtNorm = normWorktreePaths[idx];
    const inside = p => p === wtNorm || p.startsWith(wtNorm + sep);
    const claudeSessions = normSessions
      .filter(s => inside(s.normCwd))
      .map(s => s.session)
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
    const claudeRunning = normRunning.some(inside);
    // The process can't be tied to a session id, but the live one is the most recently written
    if (claudeRunning && claudeSessions[0]) claudeSessions[0] = { ...claudeSessions[0], running: true };
    return {
      ...wt,
      claudeSessions,
      claudeRunning,
      lastSessionAt: claudeSessions[0]?.lastActiveAt ?? null
    };
  });
}

function appleScriptString(s) {
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// Single line, no control characters, short enough for a tab title
function terminalTitle(s) {
  return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80);
}

// Opens a Terminal.app tab titled `title`, showing only that title. Claude
// Code's own title updates are turned off so they don't replace it.
function openInTerminal(command, title) {
  const child = spawn('osascript', [
    '-e', 'tell application "Terminal"',
    '-e', 'activate',
    '-e', `set newTab to do script ${appleScriptString(`export CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1; ${command}`)}`,
    '-e', `set custom title of newTab to ${appleScriptString(terminalTitle(title))}`,
    '-e', 'set title displays custom title of newTab to true',
    '-e', 'set title displays shell path of newTab to false',
    '-e', 'set title displays device name of newTab to false',
    '-e', 'set title displays window size of newTab to false',
    '-e', 'set title displays file name of newTab to false',
    '-e', 'end tell'
  ], { detached: true, stdio: 'ignore' });
  child.unref();
}

// Opens a new Terminal.app window resuming the session in its original directory
export async function resumeSession(sessionId) {
  if (!SESSION_ID_RE.test(sessionId)) throw new Error('Invalid session id');
  const session = await findSessionById(sessionId);
  if (!session) throw new Error('Session not found');
  if (!existsSync(session.cwd)) throw new Error(`Directory no longer exists: ${session.cwd}`);
  openInTerminal(session.resumeCommand, session.title);
}

function isValidGitHubRepo(repo) {
  if (typeof repo !== 'string') return false;
  const parts = repo.split('/');
  if (parts.length !== 2) return false;
  const [owner, name] = parts;
  if (!GITHUB_OWNER_RE.test(owner)) return false;
  if (!GITHUB_REPO_SEG_RE.test(name) || name === '.' || name === '..' || name.startsWith('-')) return false;
  return true;
}

export function validateItem(item) {
  if (!item || typeof item !== 'object') throw new Error('Invalid item');
  if (item.source === 'jira') {
    if (!JIRA_KEY_RE.test(item.key ?? '')) throw new Error('Invalid Jira key');
  } else if (item.source === 'github-pr' || item.source === 'github-issue') {
    if (!isValidGitHubRepo(item.repo) || !Number.isInteger(item.number) || item.number <= 0) {
      throw new Error('Invalid GitHub repo or number');
    }
  } else {
    throw new Error(`Can't assign a ${item.source ?? 'unknown'} item to Claude`);
  }

  if (item.role != null && !VALID_ROLES.has(item.role)) {
    throw new Error('Invalid role');
  }
  if (item.url != null && item.url !== '') {
    let parsed;
    try { parsed = new URL(item.url); } catch { throw new Error('Invalid URL'); }
    if (parsed.protocol !== 'https:' || /[\r\n]/.test(item.url)) {
      throw new Error('Invalid URL');
    }
  }
  if (item.title != null && typeof item.title !== 'string') {
    throw new Error('Invalid title');
  }
}

export async function pruneOldBriefs(dir = BRIEFS_DIR, maxAgeMs = BRIEF_MAX_AGE_MS) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  await Promise.all(entries
    .filter(e => e.isFile() && e.name.endsWith('.md'))
    .map(async e => {
      const full = join(dir, e.name);
      try {
        const { mtimeMs } = await stat(full);
        if (mtimeMs < cutoff) await unlink(full);
      } catch {}
    }));
}

// Starts an interactive Claude session in the item's worktree, seeded with a
// task brief. Interactive so Claude can ask questions; the user's default
// permission mode applies.
export async function assignToClaude(item, worktreePath) {
  validateItem(item);
  const worktree = (await listWorktreePaths()).find(wt => wt.path === worktreePath);
  if (!worktree) throw new Error('Worktree not found');

  const sanitizedItem = {
    ...item,
    title: (item.title ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300),
    url: item.url || ''
  };

  const brief = await buildTaskBrief(sanitizedItem, worktree);
  await mkdir(dirname(BRIEFS_DIR), { recursive: true, mode: 0o700 });
  await chmod(dirname(BRIEFS_DIR), 0o700).catch(() => {});
  await mkdir(BRIEFS_DIR, { recursive: true, mode: 0o700 });
  await chmod(BRIEFS_DIR, 0o700).catch(() => {});
  const slug = (sanitizedItem.key || `${sanitizedItem.repo}-${sanitizedItem.number}`).replace(/[^\w.-]+/g, '-');
  const briefPath = join(BRIEFS_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${slug}.md`);
  await writeFile(briefPath, brief, { mode: 0o600 });
  await chmod(briefPath, 0o600).catch(() => {});
  pruneOldBriefs(BRIEFS_DIR).catch(() => {});

  // The brief is read via $(cat …) so its contents never pass through quoting
  const name = sessionName(sanitizedItem);
  openInTerminal(
    `cd ${shellQuote(worktree.path)} && claude -n ${shellQuote(name)} "$(cat ${shellQuote(briefPath)})"`,
    name
  );
  return { briefPath };
}
