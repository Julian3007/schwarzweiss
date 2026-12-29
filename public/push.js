// Notifications on this device: asking for them, switching them on and off. The server sends them (server/push.mjs).
import { t } from './i18n.js';

const able = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const apple = /iPhone|iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const MINE = 'sw.push'; // whose notifications this browser gets; NO: asked and declined
const NO = 'sw.nopush';

export function createPush({ h, api, button, S, render, toast }) {
  let key = null, on = false, note = '';
  const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  /** Was this subscription made for the server's present key? Otherwise nothing arrives. */
  const fits = (sub) => { const a = sub.options?.applicationServerKey; if (!a) return true; const b = new Uint8Array(a), k = bytes(key); return b.length === k.length && b.every((x, i) => x === k[i]); };
  const current = async () => (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
  /** After signing in: is this device still known to the server? A new session has to be told again. */
  async function load() {
    if (!able || !S.user) return;
    const me = String(S.user.id);
    try {
      const state = await api('GET', '/push');
      key = state.key;
      const sub = await current();
      if (sub && (localStorage.getItem(MINE) !== me || !fits(sub))) { await sub.unsubscribe(); on = false; }
      else {
        if (sub && !state.on) await api('POST', '/push', { subscription: sub.toJSON() });
        on = !!sub && Notification.permission === 'granted';
      }
    } catch { on = false; }
    render();
  }
  async function turnOn() {
    note = '';
    try {
      // Asked first: iPhones only show the question directly after a tap.
      if (await Notification.requestPermission() !== 'granted') { note = 'push.denied'; return render(); }
      await navigator.serviceWorker.register('/sw.js');
      const reg = await navigator.serviceWorker.ready;
      await (await reg.pushManager.getSubscription())?.unsubscribe();
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(key) });
      await api('POST', '/push', { subscription: sub.toJSON() });
      localStorage.setItem(MINE, String(S.user.id)); localStorage.removeItem(NO);
      on = true; toast(t('push.isOn'));
    } catch (err) { note = err.message.startsWith('err:') ? err.message : 'push.failed'; }
    render();
  }
  async function turnOff() {
    note = '';
    await api('POST', '/push/off', {}).catch(() => {});
    await forget(); render();
  }
  /** Signed out: this browser gets nothing more, whoever signs in next. */
  async function forget() {
    on = false; localStorage.removeItem(MINE);
    if (able) await current().then((s) => s?.unsubscribe()).catch(() => {});
  }
  const test = async () => { note = ''; try { const { sent } = await api('POST', '/push/test', {}); toast(t(sent ? 'push.sent' : 'push.none')); } catch (err) { toast(t(err.message)); } };
  const problem = () => note && h('p', { class: 'wrong', role: 'alert' }, t(note));
  const ready = () => able && key;
  return {
    load, forget,
    /** On the start page, once somebody plays and has not answered yet. */
    offer: () => ready() && !on && Notification.permission !== 'denied' && !localStorage.getItem(NO) && h('section', { class: 'mine offer' }, h('h2', {}, t('push.ask')), h('p', { class: 'soft' }, t('push.about')), problem(),
      h('div', { class: 'answers' }, button(t('push.yes'), turnOn, 'main', { 'data-key': 'push-yes' }), button(t('push.no'), () => { localStorage.setItem(NO, '1'); render(); }, 'quiet', { 'data-key': 'push-no' }))),
    /** On the account page. */
    settings: () => h('section', {}, h('h2', {}, t('push.title')),
      h('p', { class: 'soft' }, t(ready() ? (Notification.permission === 'denied' ? 'push.denied' : on ? 'push.isOn' : 'push.about') : apple ? 'push.apple' : 'push.unable')), problem(),
      ready() && Notification.permission !== 'denied' && h('div', { class: 'answers' }, button(t(on ? 'push.off' : 'push.on'), on ? turnOff : turnOn, on ? '' : 'main', { 'data-key': 'push' }), on && button(t('push.test'), test, 'quiet', { 'data-key': 'push-test' }))),
  };
}
