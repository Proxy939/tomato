import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { query } from './db.js';
import { AppError } from './errors.js';

const secret = () => process.env.JWT_SECRET || 'local-development-secret';

export function signToken(user) {
  return jwt.sign({ sub: user.id, role: user.role, name: user.name }, secret(), { expiresIn: '7d' });
}

export function auth(...roles) {
  return async (req, res, next) => {
    try {
      const header = req.get('authorization') || '';
      if (!header.startsWith('Bearer ')) throw new AppError(401, 'UNAUTHORIZED', 'Bearer token required');
      const payload = jwt.verify(header.slice(7), secret());
      const { rows } = await query('SELECT id, name, email, role FROM users WHERE id = $1', [payload.sub]);
      if (!rows[0]) throw new AppError(401, 'UNAUTHORIZED', 'User no longer exists');
      if (roles.length && !roles.includes(rows[0].role)) throw new AppError(403, 'FORBIDDEN', 'Insufficient role');
      req.user = rows[0];
      next();
    } catch (error) {
      if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') {
        return next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token'));
      }
      next(error);
    }
  };
}

export async function createUser({ name, email, password, role }) {
  const id = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(password, 10);
  const { rows } = await query(
    'INSERT INTO users(id, name, email, password_hash, role) VALUES($1,$2,$3,$4,$5) RETURNING id, name, email, role',
    [id, name, email.toLowerCase(), passwordHash, role]
  );
  if (role === 'rider') await query('INSERT INTO riders(id) VALUES($1)', [id]);
  if (role === 'restaurant') await query('INSERT INTO restaurants(id) VALUES($1)', [id]);
  return rows[0];
}
