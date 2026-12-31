import { describe, expect, it } from 'vitest';
import {
  generateOpaqueToken,
  hashPassword,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
} from '../../src/auth/crypto.js';
import { loadConfig } from '../../src/config.js';
import { isValidAppSlug, schemaNameForApp } from '../../src/db/appSchema.js';
import { FileServiceError, normalizeFilePath } from '../../src/files/service.js';

describe('crypto & auth helpers', () => {
  it('hashes and verifies passwords with Argon2id', async () => {
    const hash = await hashPassword('MotDePasseSolide!2026');
    expect(hash).toContain('$argon2id$');
    expect(await verifyPassword(hash, 'MotDePasseSolide!2026')).toBe(true);
    expect(await verifyPassword(hash, 'mauvais-mot-de-passe')).toBe(false);
  });

  it('signs and verifies JWT access tokens', async () => {
    const secret = 'test-secret-minimum-32-characters-long-123456';
    const token = await signAccessToken(
      { sub: 'user-1', email: 'marianne@example.fr', role: 'admin' },
      secret,
      '123stockez',
      600,
    );
    const payload = await verifyAccessToken(token, secret, '123stockez');
    expect(payload.sub).toBe('user-1');
    expect(payload.email).toBe('marianne@example.fr');
    expect(payload.role).toBe('admin');
  });

  it('generates opaque tokens with distinct prefix and SHA-256 hash', () => {
    const t = generateOpaqueToken('stk');
    expect(t.token.startsWith('stk_')).toBe(true);
    expect(t.tokenHash).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('app schema & file path validation', () => {
  it('validates app slugs and produces safe Postgres schema names', () => {
    expect(isValidAppSlug('123ecriture')).toBe(true);
    expect(isValidAppSlug('projet-7')).toBe(true);
    expect(schemaNameForApp('projet-7')).toBe('app_projet_7');
    expect(isValidAppSlug('../hack')).toBe(false);
    expect(isValidAppSlug('UPPER')).toBe(false);
  });

  it('normalizes safe paths and blocks path traversal', () => {
    expect(normalizeFilePath('/WORLDBUILDING/notes/chap1.md')).toBe('WORLDBUILDING/notes/chap1.md');
    expect(normalizeFilePath('photos\\vacances\\img.png')).toBe('photos/vacances/img.png');
    expect(() => normalizeFilePath('../etc/passwd')).toThrow(FileServiceError);
    expect(() => normalizeFilePath('a/../b')).toThrow(FileServiceError);
    expect(() => normalizeFilePath('')).toThrow(FileServiceError);
  });

  it('validates required JWT_SECRET length in config', () => {
    expect(() => loadConfig({ JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
    const cfg = loadConfig({ JWT_SECRET: 'a'.repeat(32) });
    expect(cfg.PORT).toBe(3100);
    expect(cfg.STORAGE_BACKEND).toBe('local');
  });
});
