import { Router } from 'express';
import { listWorktrees, listAllWorktrees, createWorktree, removeWorktree, openInCode } from '../services/git.js';
import { attachClaudeSessions } from '../services/claude.js';

const router = Router();

router.get('/', async (_req, res) => {
  try {
    res.json(await attachClaudeSessions(await listAllWorktrees()));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:repoName', async (req, res) => {
  try {
    res.json(await listWorktrees(req.params.repoName));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  const { repoName, branch, prNumber } = req.body;
  if (!repoName || !branch) {
    return res.status(400).json({ error: 'repoName and branch are required' });
  }
  const validPrNumber = Number.isInteger(prNumber) && prNumber > 0 ? prNumber : undefined;
  try {
    const path = await createWorktree(repoName, branch, { prNumber: validPrNumber });
    res.json({ path });
  } catch (err) {
    res.status(err.message.startsWith('Invalid ') ? 400 : 500).json({ error: err.message });
  }
});

router.post('/open', async (req, res) => {
  const { path } = req.body;
  if (!path) {
    return res.status(400).json({ error: 'path is required' });
  }
  try {
    await openInCode(path);
    res.json({ success: true });
  } catch (err) {
    res.status(err.message === 'Worktree not found' ? 404 : 500).json({ error: err.message });
  }
});

router.delete('/', async (req, res) => {
  const { repoName, branch } = req.body;
  if (!repoName || !branch) {
    return res.status(400).json({ error: 'repoName and branch are required' });
  }
  try {
    await removeWorktree(repoName, branch);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
