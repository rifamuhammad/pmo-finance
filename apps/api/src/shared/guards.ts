/**
 * FIN-43: pengaman bersama yang dipakai lintas modul.
 * Ditaruh terpisah dari middleware/auth.ts supaya perubahan modul lain tidak bentrok.
 */
import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../middleware/auth.js';

type User = NonNullable<Request['user']>;

/** Role pusat yang boleh melihat data semua unit. Role lain dengan unit dibatasi ke unitnya sendiri. */
export const GLOBAL_ROLES = [
  'SUPER_ADMIN',
  'GM_PMO',
  'FINANCE_MANAGER',
  'ACCOUNTING',
  'PROCUREMENT',
  'TAX_OFFICER',
  'REVENUE_OPERATOR',
  'AUDITOR',
  'BENDAHARA',
  'COST_CONTROL',
];

export const isUnitScoped = (user: User) => !GLOBAL_ROLES.includes(user.roleCode) && !!user.businessUnitId;

const has = (user: User, p: string) => user.permissions.includes('*') || user.permissions.includes(p);
const isRead = (req: Request) => req.method === 'GET' || req.method === 'HEAD';

/**
 * Kunci satu modul per role. Baca butuh izin `view`. Tulis butuh izin `write`, atau salah satu `writeRoles`.
 * Auditor hanya baca.
 */
export function moduleAccess(opts: { name: string; view: string; viewRoles?: string[]; write?: string; writeRoles?: string[] }) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const user = req.user;
    if (!user) return next(new AppError(401, 'UNAUTHORIZED', 'Autentikasi diperlukan.'));
    if (!has(user, opts.view) && !opts.viewRoles?.includes(user.roleCode)) {
      return next(new AppError(403, 'FORBIDDEN_MODULE', `Akses ditolak. Modul ${opts.name} tidak tersedia untuk peran ${user.roleCode}.`));
    }
    if (isRead(req)) return next();
    if (user.roleCode === 'AUDITOR') return next(new AppError(403, 'AUDITOR_READ_ONLY', 'Peran Auditor hanya memiliki akses baca (read-only).'));
    const canWrite = (opts.write && has(user, opts.write)) || opts.writeRoles?.includes(user.roleCode) || user.permissions.includes('*');
    if (!canWrite) return next(new AppError(403, 'FORBIDDEN_MODULE', `Akses ditolak. Peran ${user.roleCode} hanya bisa melihat modul ${opts.name}.`));
    next();
  };
}

/** Pembatas jumlah request di memori, per kunci (IP atau user) dalam satu jendela waktu. */
export function rateLimit(opts: { name: string; windowMs: number; max: number; key?: (req: Request) => string; message: string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  const limiter = (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = opts.key ? opts.key(req) : (req.user?.userId ?? req.ip ?? 'unknown');
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    const cur = hits.get(key);
    const entry = cur && cur.resetAt > now ? { count: cur.count + 1, resetAt: cur.resetAt } : { count: 1, resetAt: now + opts.windowMs };
    hits.set(key, entry);
    if (entry.count > opts.max) {
      res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)));
      return next(new AppError(429, 'TOO_MANY_REQUESTS', opts.message));
    }
    next();
  };
  limiter.reset = () => hits.clear();
  return limiter;
}

const DEV_JWT = 'dev-only-pmo-utama-jwt-secret-change-in-production-2026';
const DEV_WEBHOOK = 'dev-only-webhook-hmac-secret-2026';

/** Di production, server menolak jalan kalau kunci JWT atau webhook kosong, terlalu pendek, atau masih nilai contoh. */
export function productionSecretProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.NODE_ENV !== 'production') return [];
  const problems: string[] = [];
  const check = (name: string, dev: string) => {
    const v = env[name];
    if (!v || v.length < 32 || v === dev) problems.push(`${name} wajib diisi minimal 32 karakter dan bukan nilai contoh.`);
  };
  check('JWT_SECRET', DEV_JWT);
  check('WEBHOOK_SHARED_SECRET', DEV_WEBHOOK);
  if (env.DEMO_MODE === 'true') problems.push('DEMO_MODE tidak boleh menyala di production.');
  return problems;
}
