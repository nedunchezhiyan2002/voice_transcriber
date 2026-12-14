import type { Queryable } from '../db/pool.js';
import type { DetectedLanguage } from '../lib/text.js';

export interface Transcription {
  id: string;
  title: string;
  content: string;
  language_detected: DetectedLanguage;
  provider: string;
  duration_seconds: number;
  word_count: number;
  created_at: string;
  updated_at: string;
}

export interface NewTranscription {
  title: string;
  content: string;
  language_detected: DetectedLanguage;
  provider: string;
  duration_seconds: number;
  word_count: number;
}

export type TranscriptionPatch = Partial<Pick<Transcription, 'title' | 'content' | 'language_detected' | 'word_count'>>;

export interface ListOptions {
  userId: string;
  q?: string;
  language?: DetectedLanguage;
  limit: number;
  offset: number;
}

export interface TranscriptionRepository {
  list(opts: ListOptions): Promise<{ items: Transcription[]; total: number }>;
  findById(userId: string, id: string): Promise<Transcription | null>;
  create(userId: string, data: NewTranscription): Promise<Transcription>;
  update(userId: string, id: string, patch: TranscriptionPatch): Promise<Transcription | null>;
  delete(userId: string, id: string): Promise<boolean>;
}

const COLUMNS = 'id, title, content, language_detected, provider, duration_seconds, word_count, created_at, updated_at';
const PATCHABLE = ['title', 'content', 'language_detected', 'word_count'] as const;

type Row = Omit<Transcription, 'created_at' | 'updated_at' | 'duration_seconds'> & {
  created_at: Date | string;
  updated_at: Date | string;
  duration_seconds: number | string;
};

function toEntity(row: Row): Transcription {
  return {
    ...row,
    duration_seconds: Number(row.duration_seconds),
    word_count: Number(row.word_count),
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}


export class PgTranscriptionRepository implements TranscriptionRepository {
  constructor(private readonly db: Queryable) {}

  async list({ userId, q, language, limit, offset }: ListOptions) {
    // Every query is scoped to the owner: users never see each other's transcriptions.
    const params: unknown[] = [userId];
    const where: string[] = ['user_id = $1'];
    if (q) {
      // Case-insensitive literal substring match: no LIKE wildcards to escape in user input.
      params.push(q.toLowerCase());
      where.push(`(strpos(lower(title), $${params.length}) > 0 OR strpos(lower(content), $${params.length}) > 0)`);
    }
    if (language) {
      params.push(language);
      where.push(`language_detected = $${params.length}`);
    }
    const whereSql = `WHERE ${where.join(' AND ')}`;

    const countRes = await this.db.query<{ total: string | number }>(
      `SELECT COUNT(*) AS total FROM transcriptions ${whereSql}`,
      params,
    );
    const rows = await this.db.query<Row>(
      `SELECT ${COLUMNS} FROM transcriptions ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    return { items: rows.rows.map(toEntity), total: Number(countRes.rows[0]?.total ?? 0) };
  }

  async findById(userId: string, id: string) {
    const res = await this.db.query<Row>(`SELECT ${COLUMNS} FROM transcriptions WHERE id = $1 AND user_id = $2`, [id, userId]);
    return res.rows[0] ? toEntity(res.rows[0]) : null;
  }

  async create(userId: string, data: NewTranscription) {
    const res = await this.db.query<Row>(
      `INSERT INTO transcriptions (title, content, language_detected, provider, duration_seconds, word_count, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING ${COLUMNS}`,
      [data.title, data.content, data.language_detected, data.provider, data.duration_seconds, data.word_count, userId],
    );
    return toEntity(res.rows[0]!);
  }

  async update(userId: string, id: string, patch: TranscriptionPatch) {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const key of PATCHABLE) {
      if (patch[key] === undefined) continue;
      params.push(patch[key]);
      sets.push(`${key} = $${params.length}`);
    }
    if (sets.length === 0) return this.findById(userId, id);
    sets.push('updated_at = now()');
    params.push(id, userId);
    const res = await this.db.query<Row>(
      `UPDATE transcriptions SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND user_id = $${params.length} RETURNING ${COLUMNS}`,
      params,
    );
    return res.rows[0] ? toEntity(res.rows[0]) : null;
  }

  async delete(userId: string, id: string) {
    const res = await this.db.query('DELETE FROM transcriptions WHERE id = $1 AND user_id = $2', [id, userId]);
    return (res.rowCount ?? 0) > 0;
  }
}
