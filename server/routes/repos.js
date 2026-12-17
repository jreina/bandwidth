import { Router } from 'express';
import { listLocalRepos } from '../services/git.js';

const router = Router();

router.get('/', async (_req, res) => {
  try {
    res.json(await listLocalRepos());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
