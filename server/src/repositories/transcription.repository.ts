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
  q?: string;
  language?: DetectedLanguage;
  limit: number;
  offset: number;
}

export interface TranscriptionRepository {
  list(opts: ListOptions): Promise<{ items: Transcription[]; total: number }>;
  findById(id: string): Promise<Transcription | null>;
  create(data: NewTranscription): Promise<Transcription>;
  update(id: string, patch: TranscriptionPatch): Promise<Transcription | null>;
  delete(id: string): Promise<boolean>;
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

  async list({ q, language, limit, offset }: ListOptions) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q) {
      // Case-insensitive literal substring match: no LIKE wildcards to escape in user input.
      params.push(q.toLowerCase());
      where.push(`(strpos(lower(title), $${params.length}) > 0 OR strpos(lower(content), $${params.length}) > 0)`);
    }
    if (language) {
      params.push(language);
      where.push(`language_detected = $${params.length}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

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

  async findById(id: string) {
    const res = await this.db.query<Row>(`SELECT ${COLUMNS} FROM transcriptions WHERE id = $1`, [id]);
    return res.rows[0] ? toEntity(res.rows[0]) : null;
  }

  async create(data: NewTranscription) {
    const res = await this.db.query<Row>(
      `INSERT INTO transcriptions (title, content, language_detected, provider, duration_seconds, word_count)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${COLUMNS}`,
      [data.title, data.content, data.language_detected, data.provider, data.duration_seconds, data.word_count],
    );
    return toEntity(res.rows[0]!);
  }

  async update(id: string, patch: TranscriptionPatch) {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const key of PATCHABLE) {
      if (patch[key] === undefined) continue;
      params.push(patch[key]);
      sets.push(`${key} = $${params.length}`);
    }
    if (sets.length === 0) return this.findById(id);
    sets.push('updated_at = now()');
    params.push(id);
    const res = await this.db.query<Row>(
      `UPDATE transcriptions SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING ${COLUMNS}`,
      params,
    );
    return res.rows[0] ? toEntity(res.rows[0]) : null;
  }

  async delete(id: string) {
    const res = await this.db.query('DELETE FROM transcriptions WHERE id = $1', [id]);
    return (res.rowCount ?? 0) > 0;
  }
}
