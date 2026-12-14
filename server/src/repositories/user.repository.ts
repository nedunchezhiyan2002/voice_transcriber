import type { Queryable } from '../db/pool.js';

export interface User {
  id: string;
  email: string;
  created_at: string;
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  created_at: Date | string;
}

const toUser = (r: UserRow): User => ({ id: r.id, email: r.email, created_at: new Date(r.created_at).toISOString() });

/** Thrown by `create` when the email is already registered. */
export class DuplicateEmailError extends Error {}

export class PgUserRepository {
  constructor(private readonly db: Queryable) {}

  async create(email: string, passwordHash: string): Promise<User> {
    try {
      const res = await this.db.query<UserRow>(
        'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email, password_hash, created_at',
        [email, passwordHash],
      );
      return toUser(res.rows[0]!);
    } catch (err) {
      const e = err as { code?: string; message?: string };
      if (e.code === '23505' || /duplicate key|unique/i.test(e.message ?? '')) throw new DuplicateEmailError(email);
      throw err;
    }
  }

  async findByEmail(email: string): Promise<(User & { password_hash: string }) | null> {
    const res = await this.db.query<UserRow>('SELECT id, email, password_hash, created_at FROM users WHERE email = $1', [email]);
    const row = res.rows[0];
    return row ? { ...toUser(row), password_hash: row.password_hash } : null;
  }

  async count(): Promise<number> {
    const res = await this.db.query<{ n: string | number }>('SELECT COUNT(*) AS n FROM users');
    return Number(res.rows[0]?.n ?? 0);
  }

  /** Gives transcriptions saved before accounts existed to this user. */
  async claimUnownedTranscriptions(userId: string): Promise<number> {
    const res = await this.db.query('UPDATE transcriptions SET user_id = $1 WHERE user_id IS NULL', [userId]);
    return res.rowCount ?? 0;
  }

  async createSession(tokenHash: string, userId: string, expiresAt: Date): Promise<void> {
    await this.db.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)', [tokenHash, userId, expiresAt]);
  }

  async findSessionUser(tokenHash: string): Promise<User | null> {
    const res = await this.db.query<UserRow>(
      `SELECT u.id, u.email, u.password_hash, u.created_at
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > $2`,
      [tokenHash, new Date()],
    );
    return res.rows[0] ? toUser(res.rows[0]) : null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
  }

  async deleteExpiredSessions(): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE expires_at <= $1', [new Date()]);
  }
}
