// The mails: plain text, no pictures, no tracking links. The code is not in the subject (lock screens show it).
// The mail with the code is the same whether or not there is an account.
import { oneLine, LANGS } from './accounts.mjs';

const CODE = {
  en: ['Schwarzweiß: your code', (c, o) => `Hello,\n\nyour code for Schwarzweiß, to confirm your address:\n\n${c}\n\nEnter it in the browser where you asked for it (${o}). It is valid for 10 minutes and only once.\n\nDon't pass the code on to anyone. We will never ask you for it.\nIf this wasn't you, ignore this mail: without the code nothing happens.\n\nSchwarzweiß\n`],
  de: ['Schwarzweiß: dein Code', (c, o) => `Hallo,\n\ndein Code für Schwarzweiß, um deine Adresse zu bestätigen:\n\n${c}\n\nGib ihn in dem Browser ein, in dem du ihn angefordert hast (${o}). Er gilt 10 Minuten und nur einmal.\n\nGib den Code niemandem weiter. Wir fragen dich nie danach.\nWarst du es nicht, ignoriere diese Mail: Ohne den Code passiert nichts.\n\nSchwarzweiß\n`],
  es: ['Schwarzweiß: tu código', (c, o) => `Hola:\n\ntu código para Schwarzweiß, para confirmar tu dirección:\n\n${c}\n\nEscríbelo en el navegador en el que lo pediste (${o}). Vale 10 minutos y una sola vez.\n\nNo des el código a nadie. Nunca te lo pediremos.\nSi no has sido tú, ignora este correo: sin el código no pasa nada.\n\nSchwarzweiß\n`],
};
const APPROVED = {
  en: ['Schwarzweiß: you are in', (o) => `Hello,\n\nyour access to Schwarzweiß has been approved. Sign in with your address and password here:\n${o}/\n\nNo password yet? Choose one under “Forgot password”.\n\nSchwarzweiß\n`],
  de: ['Schwarzweiß: du bist freigegeben', (o) => `Hallo,\n\ndein Zugang zu Schwarzweiß ist freigegeben. Melde dich hier mit deiner Adresse und deinem Passwort an:\n${o}/\n\nNoch kein Passwort? Wähle eins unter „Passwort vergessen“.\n\nSchwarzweiß\n`],
  es: ['Schwarzweiß: acceso aprobado', (o) => `Hola:\n\ntu acceso a Schwarzweiß está aprobado. Entra aquí con tu dirección y tu contraseña:\n${o}/\n\n¿Aún no tienes contraseña? Elige una en «He olvidado la contraseña».\n\nSchwarzweiß\n`],
};
const inLang = (texts, lang) => texts[LANGS.includes(lang) ? lang : 'de']; // lang comes from the browser
export const codeMail = (code, origin, lang) => { const [subject, text] = inLang(CODE, lang); return { subject, text: text(code, origin) }; };
export const approvedMail = (origin, lang) => { const [subject, text] = inLang(APPROVED, lang); return { subject, text: text(origin) }; };

// The invitation from the admin center, in all three languages: nobody knows yet which one the person reads. The name was typed by an
// admin and is still treated like text from outside: one line, defused, never in the subject. Opening the link changes nothing.
const INVITATION = [
  (n, u) => `Hallo${n},\n\ndu bist zu Schwarzweiß eingeladen, einem Wörterspiel für 2 bis 6 Leute. Öffne den Link, wähle Name und Passwort und tippe auf „Annehmen“:\n${u}\n\nDer Link gilt 7 Tage und nur einmal. Gib ihn niemandem weiter. Hast du die Einladung nicht erwartet, ignoriere diese Mail.`,
  (n, u) => `Hello${n},\n\nyou are invited to Schwarzweiß, a word game for 2 to 6 people. Open the link, choose a name and a password and tap “Accept”:\n${u}\n\nThe link is valid for 7 days and only once. Don't pass it on. If you didn't expect this invitation, ignore this mail.`,
  (n, u) => `Hola${n}:\n\nte han invitado a Schwarzweiß, un juego de palabras para 2 a 6 personas. Abre el enlace, elige un nombre y una contraseña y pulsa «Aceptar»:\n${u}\n\nEl enlace vale 7 días y una sola vez. No se lo pases a nadie. Si no esperabas esta invitación, ignora este correo.`,
];
export const invitationMail = (url, name) => {
  const n = defuse(oneLine(name, 60) || '');
  return { subject: 'Schwarzweiß: Einladung / Invitation / Invitación', text: `${INVITATION.map((f) => f(n && ` ${n}`, url)).join('\n\n---\n\n')}\n\nSchwarzweiß\n` };
};

// To the admin (REGISTRATION_NOTIFY_TO), in German. Name, address and message come from strangers: only in the text, never in
// the subject, and written so that no mail program makes a link of them. No link: the decision is made
// in the admin center.
export const defuse = (s) => String(s ?? '').replace(/:\/\//g, '[:]//').replace(/@/g, '[at]').replace(/([\p{L}\p{N}-])\.(?=[\p{L}\p{N}])/gu, '$1[.]');
const when = (ms) => new Date(ms).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', dateStyle: 'medium', timeStyle: 'short' });
const block = (r) => `Wer:       ${defuse(r.name)}\nAdresse:   ${defuse(r.email)}\nNachricht: ${defuse(r.message) || '(keine)'}\nZeit:      ${when(r.requested_at)}`;
const decide = (open) => `Offene Anfragen: ${open}\n\nDie Entscheidung fällt im Admincenter.\n\nName und Nachricht hat die Person selbst geschrieben; Links darin sind absichtlich unbrauchbar gemacht.\n`;
export const noticeMail = (r, open) => ({ subject: 'Schwarzweiß: neue Anfrage', text: `Schwarzweiß: Jemand möchte hinein.\n\n${block(r)}\n\n${decide(open)}` });
export const dailyMail = (rows, open) => ({ subject: `Schwarzweiß: ${rows.length} weitere Anfragen`, text: `Schwarzweiß: Seit der letzten Mail kamen ${rows.length} weitere Anfragen.\n\n${rows.map(block).join('\n\n')}\n\n${decide(open)}` });
