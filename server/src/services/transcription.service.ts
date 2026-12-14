import { countWords, detectLanguage, makeTitle } from '../lib/text.js';
import { HttpError } from '../lib/http-error.js';
import type { TranscriptionPatch, TranscriptionRepository } from '../repositories/transcription.repository.js';
import type { CreateTranscriptionInput, ListQuery, UpdateTranscriptionInput } from '../schemas/transcription.schema.js';

/** Business rules for transcriptions: derived fields (word count, language, title) live here, not in routes. */
export class TranscriptionService {
  constructor(private readonly repo: TranscriptionRepository) {}

  async list(userId: string, query: ListQuery) {
    const { page, pageSize } = query;
    const { items, total } = await this.repo.list({
      userId,
      q: query.q,
      language: query.language,
      limit: pageSize,
      offset: (page - 1) * pageSize,
    });
    return { items, page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
  }

  async get(userId: string, id: string) {
    const item = await this.repo.findById(userId, id);
    if (!item) throw new HttpError(404, 'not_found', 'Transcription not found');
    return item;
  }

  create(userId: string, input: CreateTranscriptionInput) {
    const content = input.content.trim();
    return this.repo.create(userId, {
      title: input.title ?? makeTitle(content),
      content,
      language_detected: input.language_detected ?? detectLanguage(content),
      provider: input.provider,
      duration_seconds: Math.round(input.duration_seconds * 100) / 100,
      word_count: countWords(content),
    });
  }

  async update(userId: string, id: string, input: UpdateTranscriptionInput) {
    const patch: TranscriptionPatch = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.content !== undefined) {
      patch.content = input.content.trim();
      patch.word_count = countWords(patch.content);
      // Re-detect language when the text changes, unless the caller set it explicitly.
      patch.language_detected = input.language_detected ?? detectLanguage(patch.content);
    } else if (input.language_detected !== undefined) {
      patch.language_detected = input.language_detected;
    }
    const updated = await this.repo.update(userId, id, patch);
    if (!updated) throw new HttpError(404, 'not_found', 'Transcription not found');
    return updated;
  }

  async remove(userId: string, id: string) {
    const deleted = await this.repo.delete(userId, id);
    if (!deleted) throw new HttpError(404, 'not_found', 'Transcription not found');
  }
}
