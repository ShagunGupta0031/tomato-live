import { Request, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { AppError } from './errors';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface User { id: string; role: Role }

export const signToken = (user: User) =>
  jwt.sign({ id: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });

export const currentUser = (req: Request) => (req as Request & { user: User }).user;

// auth() = any logged-in user. auth('rider') = only riders.
export const auth = (...roles: Role[]): RequestHandler => (req, _res, next) => {
  const header = req.headers.authorization;
  // Browsers cannot set headers for SSE, so ?token= is also accepted there.
  const token = header?.startsWith('Bearer ') ? header.slice(7)
    : req.path.endsWith('/track') ? String(req.query.token || '') : '';
  let user: User;
  try {
    user = jwt.verify(token, config.jwtSecret) as User;
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'Missing or invalid token');
  }
  if (roles.length && !roles.includes(user.role)) {
    throw new AppError(403, 'FORBIDDEN', 'Your role cannot do this');
  }
  (req as Request & { user: User }).user = user;
  next();
};
