// A small SMTP client without a package (from Zahlma and Fördertopf): one plain-text mail. SMTP_SECURITY: 'tls' (port 465),
// 'starttls' (587), 'none' only for tests on this machine. Errors name the step and the status code, never the server's
// answer: it can hold the address.
import { connect as tlsConnect } from 'node:tls';
import { connect as netConnect } from 'node:net';
import { randomBytes } from 'node:crypto';
import { domainToASCII } from 'node:url';

const LOCAL = ['127.0.0.1', '::1', 'localhost'];
/** The address in lower case and trimmed, or null. Strict: no spaces, brackets, commas or line breaks. */
export function checkAddress(x) {
  if (typeof x !== 'string' || x.length > 300) return null;
  const a = x.trim().toLowerCase(), m = a.match(/^([a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*)@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9])$/);
  return m && m[1].length <= 64 && a.length <= 254 && domainToASCII(m[2]) ? a : null;
}
const parts = (from) => { const m = from.match(/^\s*"?([^"<>]*?)"?\s*<([^<>]+)>\s*$/); return m ? { name: m[1], address: m[2] } : { name: '', address: from.trim() }; };
const encodeWord = (s) => (/^[A-Za-z0-9 ]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

/** The settings from SMTP_* and MAIL_FROM, or null when something is missing or wrong (why says what, never a value). */
export function mailSettings(env = process.env, why = () => {}) {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) { if (env.SMTP_HOST || env.SMTP_USER || env.SMTP_PASS) why('SMTP_HOST, SMTP_USER and SMTP_PASS belong together'); return null; }
  const c = { host: env.SMTP_HOST, port: Number(env.SMTP_PORT || 465), security: env.SMTP_SECURITY || 'tls', user: env.SMTP_USER, pass: env.SMTP_PASS, from: env.MAIL_FROM || `Schwarzweiß <${env.SMTP_USER}>` };
  if (!['tls', 'starttls'].includes(c.security) && !(c.security === 'none' && LOCAL.includes(c.host))) { why('SMTP_SECURITY: tls or starttls'); return null; }
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) { why('SMTP_PORT'); return null; }
  const v = parts(c.from);
  if (!checkAddress(v.address) || /\p{Cc}/u.test(c.from) || Buffer.byteLength(v.name) > 40) { why('MAIL_FROM'); return null; }
  return c;
}

/** Sends one mail. Throws an Error with step, code (SMTP status or 0) and sent (true: it may have arrived anyway). */
export async function sendMail(c, { to, subject, text, timeout = 30000 }) {
  const from = parts(c.from), sender = checkAddress(from.address), recipient = checkAddress(to);
  let step = 'address', sent = false;
  const fail = (code = 0) => Object.assign(new Error(`smtp ${step}${code ? ` ${code}` : ''}`), { step, code, sent });
  if (!sender || !recipient) throw fail();
  step = 'connect';
  let buffer = '', waiting = null, broken = false;
  const closed = () => { broken = true; const w = waiting; waiting = null; w?.no(fail()); };
  const onData = (d) => {
    buffer += d.toString('latin1');
    if (buffer.length > 65536) { sock.destroy(); return closed(); }
    const m = buffer.match(/(?:^|\r\n)(\d{3})(?: [^\r\n]*)?\r\n$/); // an answer ends with "NNN text", no dash after the number
    if (m && waiting) { const w = waiting; waiting = null; buffer = ''; w.ok(Number(m[1])); }
  };
  const attach = (s) => { s.on('data', onData); s.on('error', closed); s.on('close', closed); };
  let sock = c.security === 'tls' ? tlsConnect({ host: c.host, port: c.port, servername: c.host }) : netConnect({ host: c.host, port: c.port });
  attach(sock);
  const timer = setTimeout(() => { closed(); sock.destroy(); }, timeout); // for everything together, also when the server trickles
  const expect = async (want) => { const code = await new Promise((ok, no) => { if (broken) no(fail()); else waiting = { ok, no }; }); if (code !== want) throw fail(code); };
  const say = (name, line, want) => { step = name; const p = expect(want); sock.write(line + '\r\n'); return p; };
  try {
    await expect(220);
    await say('ehlo', 'EHLO schwarzweiss', 250);
    if (c.security === 'starttls') {
      await say('starttls', 'STARTTLS', 220);
      const raw = sock; raw.off('data', onData); raw.off('close', closed); buffer = ''; // what came before the encryption doesn't count
      sock = tlsConnect({ socket: raw, servername: c.host }); attach(sock);
      await new Promise((ok, no) => { waiting = { ok, no }; sock.once('secureConnect', () => { waiting = null; ok(); }); });
      await say('ehlo', 'EHLO schwarzweiss', 250);
    }
    await say('auth', 'AUTH PLAIN ' + Buffer.from(`\0${c.user}\0${c.pass}`).toString('base64'), 235);
    await say('sender', `MAIL FROM:<${sender}>`, 250);
    await say('recipient', `RCPT TO:<${recipient}>`, 250);
    await say('data', 'DATA', 354);
    sent = true;
    await say('content', [
      `From: ${from.name ? `${encodeWord(from.name)} <${sender}>` : sender}`, `To: <${recipient}>`, `Subject: ${encodeWord(subject)}`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${randomBytes(12).toString('hex')}@${sender.split('@')[1]}>`, 'Auto-Submitted: auto-generated', 'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(text).toString('base64').replace(/.{1,76}/g, '$&\r\n') + '.',
    ].join('\r\n'), 250);
    sock.write('QUIT\r\n');
  } catch (e) { if (e.sent && e.code) e.sent = false; throw e; } finally { clearTimeout(timer); sock.end(); setTimeout(() => sock.destroy(), 2000).unref(); }
}
