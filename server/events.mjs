// Live updates: one Server-Sent-Events stream per open page. It only ever says which game changed; the page then loads it (ADR 0001).
import { HttpError } from './errors.mjs';
import { SECURITY, REPLIED } from './app.mjs';

const STREAMS_MAX = 6; // per person; the oldest goes
const BEAT_MS = 25000;

/** stillIn(req): the approved user behind the request or null; asked at every beat and before every message, so that a stream ends with its session. */
export function createEvents({ stillIn, beatMs = BEAT_MS }) {
  const streams = new Map(); // user id → Set of { req, res }
  const drop = (id, s) => { streams.get(id)?.delete(s); if (!streams.get(id)?.size) streams.delete(id); s.res.end(); };
  const each = (fn) => { for (const [id, set] of [...streams]) for (const s of [...set]) fn(id, s); };
  const write = (id, s, text) => { if (stillIn(s.req)?.id === id) s.res.write(text); else drop(id, s); };
  const data = (x) => `data: ${JSON.stringify(x)}\n\n`;
  const timer = setInterval(() => each((id, s) => write(id, s, ': \n\n')), beatMs);
  timer.unref();
  return {
    changed: (userIds, game) => { for (const id of userIds) for (const s of [...streams.get(id) || []]) write(id, s, data({ game })); },
    lobbyChanged: () => each((id, s) => write(id, s, data({ lobby: true }))),
    closeAll: () => { clearInterval(timer); each(drop); },
    routes: {
      'GET /api/events': ({ req, res, user }) => {
        if (req.method === 'HEAD') throw new HttpError(405, 'method');
        // X-Accel-Buffering: the proxy (nginx) passes every line on at once.
        res.writeHead(200, { ...SECURITY, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        const s = { req, res };
        if (!streams.has(user.id)) streams.set(user.id, new Set());
        const set = streams.get(user.id);
        if (set.size >= STREAMS_MAX) { const [oldest] = set; set.delete(oldest); oldest.res.end(); }
        set.add(s);
        res.on('close', () => { set.delete(s); if (!set.size && streams.get(user.id) === set) streams.delete(user.id); });
        res.write('retry: 3000\n\n');
        return REPLIED;
      },
    },
  };
}
