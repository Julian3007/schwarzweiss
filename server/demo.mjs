// For the local demo only (index.mjs: SCHWARZWEISS_DEMO=1 on localhost, never in production): pick a name without a password, and try
// the real sign-in without a mail server: the mails land in a small mailbox on the sign-in page, and a button there stands in for the admin center.
import { HttpError } from './errors.mjs';
import { rowForMail, userForNextcloud } from './accounts.mjs';

export const DEMO_NAMES = ['Ada', 'Bruno', 'Carla', 'Dario', 'Elif', 'Frida'];

/** decide(id, access): from createAccess(), set later because both need each other. */
export function createDemo({ db, now = Date.now }) {
  const mails = [];
  const demo = {
    names: DEMO_NAMES,
    decide: null,
    send: async ({ to, subject, text }) => { mails.unshift({ to, subject, text }); mails.length = Math.min(mails.length, 6); },
    open: ['POST /api/demo/start', 'GET /api/demo/mails', 'POST /api/demo/approve'],
    routes: ({ start }) => ({
      'POST /api/demo/start': ({ res, body }) => {
        if (!DEMO_NAMES.includes(body.name)) throw new HttpError(400, 'name');
        start(res, userForNextcloud(db, { id: `demo:${body.name}`, name: body.name, lang: 'de' }, now()).user.id);
      },
      'GET /api/demo/mails': () => ({ mails, waiting: db.prepare("select email from users where access = 'waiting' and requested_at is not null").all().map((r) => r.email) }),
      'POST /api/demo/approve': ({ body }) => { const row = rowForMail(db, String(body.email)); if (!row) throw new HttpError(404, 'not-found'); return demo.decide(row.id, 'approved'); },
    }),
  };
  return demo;
}
