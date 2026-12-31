import { randomUUID } from 'node:crypto';
import type { ServerConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { generateOpaqueToken, hashPassword, sha256Hex, signAccessToken, verifyPassword } from './crypto.js';

export type TokenScope = 'data:read' | 'data:write' | 'files:read' | 'files:write';

export const ALL_SCOPES: TokenScope[] = ['data:read', 'data:write', 'files:read', 'files:write'];

export interface UserRecord {
  id: string;
  email: string;
  display_name: string | null;
  role: 'user' | 'admin';
  created_at: string;
}

export interface SessionTokens {
  user: UserRecord;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface GoogleProfile {
  sub: string;
  email: string;
  name?: string;
}

export type GoogleCodeExchanger = (code: string, codeVerifier?: string) => Promise<GoogleProfile>;

export class AuthError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class AuthService {
  constructor(
    private readonly db: DbClient,
    private readonly config: ServerConfig,
    private readonly googleExchanger?: GoogleCodeExchanger,
  ) {}

  async register(input: {
    email: string;
    password: string;
    displayName?: string;
    deviceName?: string;
    forceAdmin?: boolean;
  }): Promise<SessionTokens> {
    const email = input.email.trim().toLowerCase();
    const existing = await this.db.query<{ id: string }>(
      'SELECT id FROM stockez_core.users WHERE lower(email) = $1',
      [email],
    );
    if (existing.rowCount > 0) {
      throw new AuthError(409, 'EMAIL_EXISTS', 'Un compte existe déjà avec cette adresse e-mail');
    }

    // Premier utilisateur créé automatiquement promu admin pour faciliter le démarrage.
    const countRes = await this.db.query<{ cnt: string }>(
      'SELECT count(*)::text AS cnt FROM stockez_core.users',
    );
    const isFirst = Number(countRes.rows[0]?.cnt ?? '0') === 0;
    const role: 'user' | 'admin' = input.forceAdmin || isFirst ? 'admin' : 'user';

    const passwordHash = await hashPassword(input.password);
    const created = await this.db.query<UserRecord>(
      `INSERT INTO stockez_core.users (email, password_hash, display_name, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, display_name, role, created_at`,
      [email, passwordHash, input.displayName?.trim() || null, role],
    );
    return this.issueSession(created.rows[0], input.deviceName);
  }

  async login(input: { email: string; password: string; deviceName?: string }): Promise<SessionTokens> {
    const email = input.email.trim().toLowerCase();
    const res = await this.db.query<
      UserRecord & { password_hash: string | null; disabled_at: string | null }
    >(
      `SELECT id, email, display_name, role, password_hash, disabled_at, created_at
       FROM stockez_core.users
       WHERE lower(email) = $1`,
      [email],
    );
    const user = res.rows[0];
    if (!user || !user.password_hash || user.disabled_at) {
      throw new AuthError(401, 'INVALID_CREDENTIALS', 'Identifiants invalides');
    }
    const ok = await verifyPassword(user.password_hash, input.password);
    if (!ok) {
      throw new AuthError(401, 'INVALID_CREDENTIALS', 'Identifiants invalides');
    }
    return this.issueSession(
      {
        id: user.id,
        email: user.email,
        display_name: user.display_name,
        role: user.role,
        created_at: user.created_at,
      },
      input.deviceName,
    );
  }

  async refresh(refreshToken: string, deviceName?: string): Promise<SessionTokens> {
    const hash = sha256Hex(refreshToken);
    const res = await this.db.query<{
      id: string;
      user_id: string;
      family_id: string;
      expires_at: string;
      revoked_at: string | null;
      device_name: string | null;
    }>(
      `SELECT id, user_id, family_id, expires_at, revoked_at, device_name
       FROM stockez_core.refresh_tokens
       WHERE token_hash = $1`,
      [hash],
    );
    const row = res.rows[0];
    if (!row) {
      throw new AuthError(401, 'INVALID_REFRESH', 'Jeton de rafraîchissement invalide');
    }
    if (row.revoked_at) {
      // Réutilisation d'un jeton déjà tourné : révoque toute la famille par sécurité.
      await this.db.query(
        'UPDATE stockez_core.refresh_tokens SET revoked_at = now() WHERE family_id = $1 AND revoked_at IS NULL',
        [row.family_id],
      );
      throw new AuthError(401, 'REFRESH_REUSED', 'Session révoquée suite à une réutilisation suspecte');
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      throw new AuthError(401, 'REFRESH_EXPIRED', 'Jeton de rafraîchissement expiré');
    }

    const userRes = await this.db.query<UserRecord & { disabled_at: string | null }>(
      `SELECT id, email, display_name, role, disabled_at, created_at
       FROM stockez_core.users WHERE id = $1`,
      [row.user_id],
    );
    const user = userRes.rows[0];
    if (!user || user.disabled_at) {
      throw new AuthError(401, 'USER_DISABLED', 'Compte désactivé');
    }

    const next = generateOpaqueToken('stkr');
    const expiresAt = new Date(Date.now() + this.config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
    await this.db.transaction(async (tx) => {
      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO stockez_core.refresh_tokens (user_id, family_id, token_hash, device_name, expires_at)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [user.id, row.family_id, next.tokenHash, deviceName ?? row.device_name, expiresAt.toISOString()],
      );
      await tx.query(
        `UPDATE stockez_core.refresh_tokens
         SET revoked_at = now(), replaced_by = $2
         WHERE id = $1`,
        [row.id, inserted.rows[0].id],
      );
    });

    const accessToken = await signAccessToken(
      { sub: user.id, email: user.email, role: user.role },
      this.config.JWT_SECRET,
      this.config.JWT_ISSUER,
      this.config.ACCESS_TOKEN_TTL_SECONDS,
    );
    return {
      user: {
        id: user.id,
        email: user.email,
        display_name: user.display_name,
        role: user.role,
        created_at: user.created_at,
      },
      accessToken,
      refreshToken: next.token,
      expiresIn: this.config.ACCESS_TOKEN_TTL_SECONDS,
    };
  }

  async logout(refreshToken: string): Promise<void> {
    const hash = sha256Hex(refreshToken);
    await this.db.query(
      'UPDATE stockez_core.refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL',
      [hash],
    );
  }

  getGoogleAuthUrl(state: string, codeChallenge?: string): string {
    if (!this.config.GOOGLE_CLIENT_ID || !this.config.GOOGLE_REDIRECT_URI) {
      throw new AuthError(501, 'GOOGLE_NOT_CONFIGURED', 'Google OAuth non configuré sur ce serveur');
    }
    const params = new URLSearchParams({
      client_id: this.config.GOOGLE_CLIENT_ID,
      redirect_uri: this.config.GOOGLE_REDIRECT_URI,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      access_type: 'offline',
      prompt: 'select_account',
    });
    if (codeChallenge) {
      params.set('code_challenge', codeChallenge);
      params.set('code_challenge_method', 'S256');
    }
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async loginWithGoogleCode(
    code: string,
    codeVerifier?: string,
    deviceName?: string,
  ): Promise<SessionTokens> {
    const profile = this.googleExchanger
      ? await this.googleExchanger(code, codeVerifier)
      : await this.exchangeGoogleCode(code, codeVerifier);

    const email = profile.email.trim().toLowerCase();
    const existing = await this.db.query<UserRecord & { disabled_at: string | null }>(
      `SELECT id, email, display_name, role, disabled_at, created_at
       FROM stockez_core.users
       WHERE google_sub = $1 OR lower(email) = $2
       LIMIT 1`,
      [profile.sub, email],
    );

    let user: UserRecord;
    if (existing.rows[0]) {
      if (existing.rows[0].disabled_at) {
        throw new AuthError(401, 'USER_DISABLED', 'Compte désactivé');
      }
      await this.db.query(
        'UPDATE stockez_core.users SET google_sub = $2, updated_at = now() WHERE id = $1 AND google_sub IS NULL',
        [existing.rows[0].id, profile.sub],
      );
      user = {
        id: existing.rows[0].id,
        email: existing.rows[0].email,
        display_name: existing.rows[0].display_name,
        role: existing.rows[0].role,
        created_at: existing.rows[0].created_at,
      };
    } else {
      if (!this.config.ALLOW_REGISTRATION) {
        throw new AuthError(403, 'REGISTRATION_DISABLED', 'Création de compte désactivée');
      }
      const countRes = await this.db.query<{ cnt: string }>(
        'SELECT count(*)::text AS cnt FROM stockez_core.users',
      );
      const role = Number(countRes.rows[0]?.cnt ?? '0') === 0 ? 'admin' : 'user';
      const created = await this.db.query<UserRecord>(
        `INSERT INTO stockez_core.users (email, display_name, google_sub, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, display_name, role, created_at`,
        [email, profile.name ?? null, profile.sub, role],
      );
      user = created.rows[0];
    }

    return this.issueSession(user, deviceName);
  }

  async createApiToken(input: {
    userId: string;
    name: string;
    appSlug?: string | null;
    deviceName?: string | null;
    scopes?: TokenScope[];
    pathPrefix?: string | null;
    expiresInDays?: number | null;
  }): Promise<{
    id: string;
    token: string;
    tokenPrefix: string;
    name: string;
    appSlug: string | null;
    deviceName: string | null;
    scopes: TokenScope[];
    pathPrefix: string | null;
    expiresAt: string | null;
  }> {
    const { token, tokenPrefix, tokenHash } = generateOpaqueToken('stk');
    const scopes = input.scopes && input.scopes.length > 0 ? input.scopes : ALL_SCOPES;
    const expiresAt = input.expiresInDays
      ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString()
      : null;

    const res = await this.db.query<{ id: string }>(
      `INSERT INTO stockez_core.api_tokens
         (user_id, name, token_prefix, token_hash, app_slug, device_name, scopes, path_prefix, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [
        input.userId,
        input.name,
        tokenPrefix,
        tokenHash,
        input.appSlug ?? null,
        input.deviceName ?? null,
        scopes,
        input.pathPrefix ?? null,
        expiresAt,
      ],
    );

    return {
      id: res.rows[0].id,
      token,
      tokenPrefix,
      name: input.name,
      appSlug: input.appSlug ?? null,
      deviceName: input.deviceName ?? null,
      scopes,
      pathPrefix: input.pathPrefix ?? null,
      expiresAt,
    };
  }

  async listApiTokens(userId: string) {
    const res = await this.db.query<{
      id: string;
      name: string;
      token_prefix: string;
      app_slug: string | null;
      device_name: string | null;
      scopes: string[];
      path_prefix: string | null;
      expires_at: string | null;
      last_used_at: string | null;
      revoked_at: string | null;
      created_at: string;
    }>(
      `SELECT id, name, token_prefix, app_slug, device_name, scopes, path_prefix,
              expires_at, last_used_at, revoked_at, created_at
       FROM stockez_core.api_tokens
       WHERE user_id = $1
       ORDER BY created_at DESC`,
      [userId],
    );
    return res.rows;
  }

  async revokeApiToken(userId: string, tokenId: string, isAdmin = false): Promise<boolean> {
    const res = isAdmin
      ? await this.db.query(
          'UPDATE stockez_core.api_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
          [tokenId],
        )
      : await this.db.query(
          'UPDATE stockez_core.api_tokens SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
          [tokenId, userId],
        );
    return res.rowCount > 0;
  }

  async authenticateApiToken(rawToken: string): Promise<{
    userId: string;
    email: string;
    role: 'user' | 'admin';
    appSlug: string | null;
    scopes: string[];
    pathPrefix: string | null;
    tokenId: string;
  } | null> {
    const hash = sha256Hex(rawToken);
    const res = await this.db.query<{
      id: string;
      user_id: string;
      app_slug: string | null;
      scopes: string[];
      path_prefix: string | null;
      expires_at: string | null;
      revoked_at: string | null;
      email: string;
      role: 'user' | 'admin';
      disabled_at: string | null;
    }>(
      `SELECT t.id, t.user_id, t.app_slug, t.scopes, t.path_prefix, t.expires_at, t.revoked_at,
              u.email, u.role, u.disabled_at
       FROM stockez_core.api_tokens t
       JOIN stockez_core.users u ON u.id = t.user_id
       WHERE t.token_hash = $1`,
      [hash],
    );
    const row = res.rows[0];
    if (!row || row.revoked_at || row.disabled_at) return null;
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return null;

    // Mise à jour asynchrone sans bloquer la requête
    void this.db
      .query('UPDATE stockez_core.api_tokens SET last_used_at = now() WHERE id = $1', [row.id])
      .catch(() => undefined);

    return {
      userId: row.user_id,
      email: row.email,
      role: row.role,
      appSlug: row.app_slug,
      scopes: row.scopes,
      pathPrefix: row.path_prefix,
      tokenId: row.id,
    };
  }

  private async issueSession(user: UserRecord, deviceName?: string): Promise<SessionTokens> {
    const refresh = generateOpaqueToken('stkr');
    const familyId = randomUUID();
    const expiresAt = new Date(Date.now() + this.config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
    await this.db.query(
      `INSERT INTO stockez_core.refresh_tokens (user_id, family_id, token_hash, device_name, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [user.id, familyId, refresh.tokenHash, deviceName ?? null, expiresAt.toISOString()],
    );
    const accessToken = await signAccessToken(
      { sub: user.id, email: user.email, role: user.role },
      this.config.JWT_SECRET,
      this.config.JWT_ISSUER,
      this.config.ACCESS_TOKEN_TTL_SECONDS,
    );
    return {
      user,
      accessToken,
      refreshToken: refresh.token,
      expiresIn: this.config.ACCESS_TOKEN_TTL_SECONDS,
    };
  }

  private async exchangeGoogleCode(code: string, codeVerifier?: string): Promise<GoogleProfile> {
    if (
      !this.config.GOOGLE_CLIENT_ID ||
      !this.config.GOOGLE_CLIENT_SECRET ||
      !this.config.GOOGLE_REDIRECT_URI
    ) {
      throw new AuthError(501, 'GOOGLE_NOT_CONFIGURED', 'Google OAuth non configuré sur ce serveur');
    }
    const body = new URLSearchParams({
      code,
      client_id: this.config.GOOGLE_CLIENT_ID,
      client_secret: this.config.GOOGLE_CLIENT_SECRET,
      redirect_uri: this.config.GOOGLE_REDIRECT_URI,
      grant_type: 'authorization_code',
    });
    if (codeVerifier) body.set('code_verifier', codeVerifier);

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!tokenRes.ok) {
      throw new AuthError(401, 'GOOGLE_EXCHANGE_FAILED', 'Échec de vérification du code Google');
    }
    const tokens = (await tokenRes.json()) as { access_token?: string };
    if (!tokens.access_token) {
      throw new AuthError(401, 'GOOGLE_EXCHANGE_FAILED', 'Jeton Google manquant');
    }
    const infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    if (!infoRes.ok) {
      throw new AuthError(401, 'GOOGLE_USERINFO_FAILED', 'Impossible de lire le profil Google');
    }
    const info = (await infoRes.json()) as {
      sub?: string;
      email?: string;
      name?: string;
      email_verified?: boolean;
    };
    if (!info.sub || !info.email || info.email_verified === false) {
      throw new AuthError(401, 'GOOGLE_EMAIL_UNVERIFIED', 'Adresse e-mail Google non vérifiée');
    }
    return { sub: info.sub, email: info.email, name: info.name };
  }
}
