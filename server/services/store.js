import { readFile, writeFile, rename, mkdir, chmod } from 'fs/promises';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';

// Personal state that GitHub/Jira don't hold: per-item notes, pins and snoozes,
// plus free-text commitments. Kept in a gitignored JSON file next to the server.
const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_FILE = resolve(__dirname, '../data/state.json');

const ANNOTATION_FIELDS = ['note', 'pinned', 'snoozedUntil'];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DUE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ID_LENGTH = 300;
const MAX_NOTE_LENGTH = 10000;
const MAX_TITLE_LENGTH = 500;

function assertValidId(id) {
  if (typeof id !== 'string' || !id || id.length > MAX_ID_LENGTH || FORBIDDEN_KEYS.has(id)) {
    throw new Error('Invalid id');
  }
}

function validatePatchField(field, value) {
  if (value === null || value === '' || value === false) return;
  if (field === 'note') {
    if (typeof value !== 'string' || value.length > MAX_NOTE_LENGTH) {
      throw new Error('Invalid note');
    }
  } else if (field === 'pinned') {
    if (typeof value !== 'boolean') {
      throw new Error('Invalid pinned value');
    }
  } else if (field === 'snoozedUntil') {
    if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
      throw new Error('Invalid snoozedUntil timestamp');
    }
  }
}

function emptyState() {
  return { annotations: Object.create(null), commitments: [] };
}

export function createStore(stateFile = DEFAULT_STATE_FILE) {
  async function load() {
    try {
      const parsed = JSON.parse(await readFile(stateFile, 'utf8'));
      const annotations = Object.create(null);
      if (parsed.annotations && typeof parsed.annotations === 'object') {
        for (const [k, v] of Object.entries(parsed.annotations)) {
          if (!FORBIDDEN_KEYS.has(k)) annotations[k] = v;
        }
      }
      return {
        annotations,
        commitments: Array.isArray(parsed.commitments) ? parsed.commitments : []
      };
    } catch (err) {
      // A corrupt file throws rather than being silently replaced with empty state
      if (err.code === 'ENOENT') return emptyState();
      throw err;
    }
  }

  // Serialize read-modify-write cycles so concurrent requests can't clobber each other
  let queue = Promise.resolve();
  function mutate(fn) {
    const run = queue.then(async () => {
      const state = await load();
      const result = fn(state);
      const dir = dirname(stateFile);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
      const tmp = `${stateFile}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      await chmod(tmp, 0o600).catch(() => {});
      await rename(tmp, stateFile);
      return result;
    });
    queue = run.catch(() => {});
    return run;
  }

  function getState() {
    return load();
  }

  // Merges `patch` into the item's annotation. null / '' / false clear a field;
  // an annotation with no fields left is deleted. Returns the annotation or null.
  async function annotate(id, patch) {
    assertValidId(id);
    if (!patch || typeof patch !== 'object') throw new Error('Invalid patch');
    for (const field of ANNOTATION_FIELDS) {
      if (Object.hasOwn(patch, field)) validatePatchField(field, patch[field]);
    }
    return mutate(state => {
      const existing = Object.hasOwn(state.annotations, id) ? state.annotations[id] : undefined;
      const next = { ...existing };
      for (const field of ANNOTATION_FIELDS) {
        if (!Object.hasOwn(patch, field)) continue;
        const value = patch[field];
        if (value === null || value === '' || value === false) delete next[field];
        else next[field] = value;
      }
      if (!ANNOTATION_FIELDS.some(f => Object.hasOwn(next, f))) {
        delete state.annotations[id];
        return null;
      }
      next.updatedAt = new Date().toISOString();
      state.annotations[id] = next;
      return next;
    });
  }

  async function addCommitment({ title, dueDate }) {
    if (typeof title !== 'string' || !title.trim() || title.trim().length > MAX_TITLE_LENGTH) {
      throw new Error(`Invalid title (must be 1-${MAX_TITLE_LENGTH} characters)`);
    }
    if (dueDate != null && dueDate !== '' && (typeof dueDate !== 'string' || !DUE_DATE_RE.test(dueDate))) {
      throw new Error('Invalid dueDate (expected YYYY-MM-DD)');
    }
    return mutate(state => {
      const commitment = {
        id: `commitment-${randomUUID()}`,
        title: title.trim(),
        dueDate: dueDate || null,
        createdAt: new Date().toISOString()
      };
      state.commitments.push(commitment);
      return commitment;
    });
  }

  async function removeCommitment(id) {
    assertValidId(id);
    return mutate(state => {
      state.commitments = state.commitments.filter(c => c.id !== id);
      delete state.annotations[id];
    });
  }

  return { getState, annotate, addCommitment, removeCommitment };
}

const defaultStore = createStore(DEFAULT_STATE_FILE);
export const getState = defaultStore.getState;
export const annotate = defaultStore.annotate;
export const addCommitment = defaultStore.addCommitment;
export const removeCommitment = defaultStore.removeCommitment;
