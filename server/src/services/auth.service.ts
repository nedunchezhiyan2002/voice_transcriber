import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from '../lib/http-error.js';
import type { Logger } from '../lib/logger.js';
import { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from '../lib/password.js';
import { DuplicateEmailError, type PgUserRepository, type User } from '../repositories/user.repository.js';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface AuthResult {
  user: User;
  /** Opaque session token for the cookie. Only its hash is stored. */
  token: string;
  expiresAt: Date;
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export class AuthService {
  constructor(
    private readonly users: PgUserRepository,
    private readonly logger: Logger,
    private readonly opts: { allowSignups: boolean },
  ) {}

  async register(email: string, password: string): Promise<AuthResult> {
    if (!this.opts.allowSignups) throw new HttpError(403, 'signups_disabled', 'New sign-ups are disabled on this server');
    let user: User;
    try {
      user = await this.users.create(email, await hashPassword(password));
    } catch (err) {
      if (err instanceof DuplicateEmailError) throw new HttpError(409, 'email_taken', 'An account with this email already exists');
      throw err;
    }
    // The first account inherits transcriptions saved before sign-in existed.
    if ((await this.users.count()) === 1) {
      const claimed = await this.users.claimUnownedTranscriptions(user.id);
      if (claimed) this.logger.info({ userId: user.id, claimed }, 'first account claimed existing transcriptions');
    }
    return this.startSession(user);
  }

  async login(email: string, password: string): Promise<AuthResult> {
    const found = await this.users.findByEmail(email);
    // Always run the hash so a wrong email and a wrong password take the same time.
    const ok = await verifyPassword(password, found?.password_hash ?? DUMMY_PASSWORD_HASH);
    if (!found || !ok) throw new HttpError(401, 'invalid_credentials', 'Incorrect email or password');
    const { password_hash: _ignored, ...user } = found;
    return this.startSession(user);
  }

  async logout(token: string | undefined): Promise<void> {
    if (token) await this.users.deleteSession(hashToken(token));
  }

  /** The signed-in user for a session token, or null if missing, unknown or expired. */
  async authenticate(token: string | undefined): Promise<User | null> {
    if (!token || token.length > 128) return null;
    return this.users.findSessionUser(hashToken(token));
  }

  private async startSession(user: User): Promise<AuthResult> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await this.users.createSession(hashToken(token), user.id, expiresAt);
    // Opportunistic cleanup; failures here must not block sign-in.
    this.users.deleteExpiredSessions().catch((err: Error) => this.logger.warn({ err: err.message }, 'session cleanup failed'));
    return { user, token, expiresAt };
  }
}
