// Sign-in for the local demo: pick a name, no password. index.mjs only uses it on localhost with SCHWARZWEISS_DEMO=1 and never in production.
import { createHash, randomBytes } from 'node:crypto';
import { HttpError } from './errors.mjs';

const COOKIE = 'schwarzweiss_demo';
const hash = (t) => createHash('sha256').update(t).digest('hex');
export const DEMO_NAMES = ['Ada', 'Bruno', 'Carla', 'Dario', 'Elif', 'Frida'];

export function createDemo(db, now = Date.now) {
  const token = (req) => (req.headers.cookie || '').match(/(?:^|;\s*)schwarzweiss_demo=([A-Za-z0-9_-]+)/)?.[1] || '';
  const sessionUser = (req) => {
    const u = token(req) && db.prepare('select u.id, u.name, u.lang from sessions s join users u on u.id = s.user_id where s.token_hash = ?').get(hash(token(req)));
    return u ? { ...u, access: 'approved' } : null;
  };
  return {
    sessionUser,
    open: ['GET /api/me', 'POST /api/demo/sign-in'],
    routes: {
      'GET /api/me': ({ user }) => ({ user, demo: DEMO_NAMES }),
      'POST /api/demo/sign-in': ({ res, body }) => {
        if (!DEMO_NAMES.includes(body.name)) throw new HttpError(400, 'name');
        const id = db.prepare('select id from users where name = ?').get(body.name)?.id
          ?? db.prepare('insert into users (name, created_at) values (?, ?)').run(body.name, now()).lastInsertRowid;
        const t = randomBytes(32).toString('base64url');
        db.prepare('insert into sessions values (?, ?, ?, ?)').run(hash(t), id, now(), now());
        res.setHeader('Set-Cookie', `${COOKIE}=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);
      },
      'POST /api/sign-out': ({ req, res }) => {
        db.prepare('delete from sessions where token_hash = ?').run(hash(token(req)));
        res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
      },
    },
  };
}
