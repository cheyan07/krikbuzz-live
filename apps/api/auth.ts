import { type Express, type RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { User } from '../../packages/database/users.js';
import { settings } from '../../packages/shared/config.js';
import { HttpError } from './http.js';
import { limit } from './limit.js';
const jwtKey = z.string().min(48).parse(settings.JWT_SECRET);
export const signup = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  password: z
    .string()
    .min(8)
    .refine((p) => Buffer.byteLength(p) <= 72),
  name: z.string().trim().min(1).max(50),
});
const login = signup.omit({ name: true });
const issuer = 'krikbuzz';
export const protect: RequestHandler = async (req, res, next) => {
  const token = /^Bearer ([^ ]+)$/i.exec(req.get('authorization') ?? '')?.[1];
  let id: string;
  try {
    const payload = jwt.verify(token ?? '', jwtKey, { algorithms: ['HS256'], issuer });
    id = z
      .string()
      .regex(/^[a-f0-9]{24}$/)
      .parse(payload.sub);
  } catch {
    throw new HttpError(401, 'Please sign in');
  }
  const user = await User.findById(id).lean();
  if (!user) throw new HttpError(401, 'Please sign in');
  res.locals.user = { id, name: user.name, role: user.role };
  next();
};
export const admin: RequestHandler = (_req, res, next) => {
  if (res.locals.user.role !== 'admin') throw new HttpError(403, 'Admin required');
  next();
};
export function authRoutes(app: Express, redis: Redis) {
  const dummy = bcrypt.hashSync('unused comparison', 12);
  for (const action of ['signup', 'login']) {
    app.post('/api/auth/' + action, async (req, res) => {
      await limit(redis, 'auth:' + req.ip, 120, 60000);
      const { email, password } = login.parse(req.body);
      await limit(redis, 'auth:email:' + action + ':' + email, 15, 60000);
      const find = async () => {
        const found = await User.findOne({ email }).select('+hash');
        if (!(await bcrypt.compare(password, found?.hash ?? dummy)) || !found)
          throw new HttpError(401, 'Invalid credentials');
        return found;
      };
      const user =
        action === 'signup'
          ? await User.create({
              email,
              hash: await bcrypt.hash(password, 12),
              name: signup.parse(req.body).name,
              role: 'fan',
            })
          : await find();
      const token = jwt.sign({}, jwtKey, {
        subject: user.id,
        issuer,
        expiresIn: '6h',
        algorithm: 'HS256',
      });
      res.json({ token, user: { id: user.id, email, name: user.name, role: user.role } });
    });
  }
}
