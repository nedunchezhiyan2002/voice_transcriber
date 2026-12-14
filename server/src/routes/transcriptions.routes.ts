import { Router } from 'express';
import { currentUser } from '../middleware/auth.js';
import { parseOrThrow } from '../middleware/validate.js';
import {
  CreateTranscriptionSchema,
  IdParamSchema,
  ListQuerySchema,
  UpdateTranscriptionSchema,
} from '../schemas/transcription.schema.js';
import type { TranscriptionService } from '../services/transcription.service.js';

export function transcriptionsRouter(service: TranscriptionService): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    const query = parseOrThrow(ListQuerySchema, req.query);
    res.json(await service.list(currentUser(res).id, query));
  });

  router.get('/:id', async (req, res) => {
    const { id } = parseOrThrow(IdParamSchema, req.params);
    res.json(await service.get(currentUser(res).id, id));
  });

  router.post('/', async (req, res) => {
    const input = parseOrThrow(CreateTranscriptionSchema, req.body);
    const created = await service.create(currentUser(res).id, input);
    res.status(201).location(`${req.baseUrl}/${created.id}`).json(created);
  });

  router.patch('/:id', async (req, res) => {
    const { id } = parseOrThrow(IdParamSchema, req.params);
    const input = parseOrThrow(UpdateTranscriptionSchema, req.body);
    res.json(await service.update(currentUser(res).id, id, input));
  });

  router.delete('/:id', async (req, res) => {
    const { id } = parseOrThrow(IdParamSchema, req.params);
    await service.remove(currentUser(res).id, id);
    res.status(204).end();
  });

  return router;
}
