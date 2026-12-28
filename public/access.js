// Who gets in: address and password, the ways with a code by mail (ask for access, forgotten password), a personal invitation, the
// waiting page, the own account. Drawn like every other page from its state, so a redraw or another language loses nothing that was typed.
import { t, lang } from './i18n.js';

/** whoAmI(): looks again who is signed in. left(): the account is gone or signed out; clears this browser. */
export function createAccess({ push, h, api, button, avatar, S, render, whoAmI, left }) {
  let A;
  let run = 0; // grows with every change of the step: an answer that comes too late changes nothing
  const reset = (step = 'signin', more = {}) => { run++; A = { step, v: { email: A?.v.email || '' }, error: '', note: '', busy: false, ...more }; };
  reset();
  const to = (step, more = {}) => { const { v, way, invitation } = A; reset(step, { way, invitation, v: { ...v, password: '', old: '', code: '' }, ...more }); show(); };
  const show = () => { render(); document.querySelector('.access input:not([hidden]):not([readonly])')?.focus({ preventScroll: true }); mails(); };

  // ---- pieces ----
  const input = (name, more = {}) => h('input', { name, required: true, 'data-key': `a-${name}`, value: A.v[name] || '', oninput: (e) => { A.v[name] = e.target.value; }, ...more });
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', {}, label), control, hint && h('small', {}, hint));
  const email = (more) => field(t('mail.address'), input('email', { type: 'email', autocomplete: 'username', maxlength: 254, autocapitalize: 'none', spellcheck: 'false', ...more }));
  /** The address goes along unseen, so that password managers store both. */
  const forManager = () => input('email', { type: 'email', autocomplete: 'username', readonly: true, hidden: true });
  const newPassword = () => field(t('password.new'), input('password', { type: 'password', autocomplete: 'new-password', maxlength: 256 }), t('password.rule'));
  const name = () => field(t('access.name'), input('name', { maxlength: 60, autocomplete: 'nickname' }));
  const message = () => field(t('access.message'), h('textarea', { name: 'message', maxlength: 500, rows: 3, 'data-key': 'a-message', value: A.v.message || '', oninput: (e) => { A.v.message = e.target.value; } }));
  const other = (label, onclick, key) => button(label, onclick, 'quiet', { 'data-key': key });
  const more = (...kids) => h('div', { class: 'ways' }, kids);

  /** A form with one button, off while its action runs. What goes wrong shows above the button. on: { code: () => … } for errors with a way on. */
  function form(fields, label, action, on = {}) {
    return h('form', { class: 'access', onsubmit: async (e) => {
      e.preventDefault();
      if (A.busy) return;
      for (const el of e.target.elements) if (el.name) A.v[el.name] = el.value; // password managers don't always tell
      const mine = run;
      A.busy = true; A.error = ''; A.note = ''; render();
      try { await action(); } catch (err) {
        if (mine !== run) return;
        A.busy = false;
        const way = on[err.message.replace('err:', '')];
        if (way) return way();
        A.error = err.message;
      }
      if (mine === run) { A.busy = false; render(); if (document.activeElement === document.body) document.querySelector('[data-key=a-go]')?.focus({ preventScroll: true }); }
    } }, fields, A.error && h('p', { class: 'wrong', role: 'alert' }, t(A.error)), h('button', { class: 'main big', type: 'submit', disabled: A.busy, 'data-key': 'a-go' }, label));
  }
  const page = (title, lead, ...kids) => h('section', { class: 'accesspage' }, title && h('h2', {}, title), A.note && h('p', { class: 'note', role: 'status' }, t(A.note)), lead && h('p', {}, lead), kids);
  async function entered({ access }) {
    if (access === 'refused') { reset('signin', { error: 'access.refused' }); return render(); }
    reset(); await whoAmI();
  }
  const forget = () => { if (location.hash.startsWith('#invitation=')) history.replaceState(null, '', '#/'); };
  const toSignIn = () => { forget(); to('signin', { invitation: null, way: null }); };
  const expired = () => to('address', { error: 'err:code-expired' });
  const gone = () => { forget(); to('gone', { invitation: null }); };

  // ---- the steps ----
  const TITLES = { request: ['access.title', 'access.steps'], forgot: ['password.forgot', 'password.steps'], invitation: ['invitation.title', 'invitation.steps'] };
  const steps = {
    signin: () => page(null, null, S.ways?.mail ? [form([email(), field(t('password.label'), input('password', { type: 'password', autocomplete: 'current-password', maxlength: 256 }))], t('mail.signin'),
      async () => entered(await api('POST', '/mail/sign-in', { email: A.v.email.trim(), password: A.v.password }))),
    more(other(t('access.title'), () => to('address', { way: 'request' }), 'a-request'), other(t('password.forgot'), () => to('address', { way: 'forgot' }), 'a-forgot'))]
      : A.error && h('p', { class: 'wrong', role: 'alert' }, t(A.error)),
    S.ways?.nextcloud && h('a', { class: 'button', href: '/api/nextcloud/start', 'data-key': 'a-nc' }, t('nc.signin'))),
    address: () => page(t(TITLES[A.way][0]), t(TITLES[A.way][1]), form([email()], t('mail.send'), async () => {
      A.v.email = A.v.email.trim();
      await api('POST', '/mail/code', { email: A.v.email, lang });
      to('code');
    }), more(other(t('mail.back'), toSignIn, 'a-back'))),
    code: () => page(t(TITLES[A.way][0]), t('mail.sent', { email: A.v.email }), form([forManager(), field(t('mail.code'), input('code', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 9, class: 'code' }))], t('mail.next'), async () => {
      const body = { email: A.v.email, code: A.v.code };
      if (A.way === 'invitation') { await api('POST', '/mail/invitation/check', { ...body, token: A.invitation }); return to('accept', { proven: true }); }
      const { known } = await api('POST', '/mail/check', body);
      if (known) to('password', { note: A.way === 'request' ? 'access.hasAccount' : '' }); else to('request', { note: A.way === 'forgot' ? 'access.noAccount' : '' });
    }, { 'code-expired': expired, 'invitation-gone': gone }), more(other(t('mail.other'), () => to('address'), 'a-back'))),
    request: () => page(t('access.title'), t('access.text'), form([forManager(), name(), newPassword(), message()], t('access.send'), async () => {
      const { email: address, name: who, password, message: text } = A.v;
      await entered(await api('POST', '/mail/request', { email: address, name: who, password, message: text || '', lang }));
    }, { 'code-expired': expired, 'account-exists': () => to('password', { note: 'access.hasAccount' }) }), more(other(t('mail.back'), toSignIn, 'a-back'))),
    password: () => page(t('password.new'), t('password.ends'), form([forManager(), newPassword()], t('password.save'),
      async () => entered(await api('POST', '/mail/password', { email: A.v.email, password: A.v.password })),
      { 'code-expired': expired, 'no-account': () => to('request', { note: 'access.noAccount' }) }), more(other(t('mail.back'), toSignIn, 'a-back'))),
    // A personal invitation: opening it changes nothing, only "Accept" uses it up.
    opening: () => page(t('invitation.title'), A.error ? null : t('invitation.opening'), A.error && [h('p', { class: 'wrong', role: 'alert' }, t(A.error)), button(t('invitation.retry'), () => open(A.invitation, true), 'main big')]),
    accept: () => page(t('invitation.title'), t('invitation.text'), form([email({ readonly: true }), name(), newPassword()], t('invitation.accept'), async () => {
      const done = await api('POST', '/mail/invitation/accept', { token: A.invitation, email: A.v.email, name: A.v.name, password: A.v.password, lang });
      forget();
      if (!done.signIn) return entered(done);
      to('signin', { invitation: null, note: 'invitation.hasAccount' });
      await whoAmI(); // someone who was waiting here may be in now
    }, { 'invitation-gone': gone, ...(A.proven && { 'code-expired': expired }) }), more(other(t('mail.toSignIn'), toSignIn, 'a-back'))),
    gone: () => page(t('invitation.title'), t('err:invitation-gone'), more(other(t('access.title'), () => to('address', { way: 'request' }), 'a-request'), other(t('mail.toSignIn'), toSignIn, 'a-back'))),
  };
  /** Coming here again (another language, back to the tab) goes on where it was. */
  async function open(token, again = false) {
    if (!again && A.invitation === token) return render();
    reset('opening', { invitation: token, way: 'invitation' });
    const mine = run;
    render();
    try {
      const inv = await api('POST', '/mail/invitation/see', { token });
      if (mine !== run) return;
      A.v.name = inv.name;
      if (inv.email) { A.v.email = inv.email; to('accept'); } else to('address');
    } catch (err) {
      if (mine !== run) return;
      if (['err:invitation-gone', 'err:not-found'].includes(err.message)) gone(); else { A.error = err.message; render(); }
    }
  }

  // ---- local demo: invented people, and the mails that would have been sent ----
  let box = null;
  async function mails() {
    if (!S.ways?.demo) return;
    box = await api('GET', '/demo/mails').catch(() => null);
    render();
  }
  const demo = () => S.ways?.demo && [
    !S.user && h('section', {}, h('h2', {}, t('demo')),
      h('div', { class: 'who' }, S.ways.demo.map((who, i) => button([avatar(who, i, 'big'), h('span', {}, who)], async () => { await api('POST', '/demo/start', { name: who }); reset(); await whoAmI(); }, 'seat'))),
      h('p', { class: 'soft' }, t('demo.hint'))),
    h('details', { class: 'fold', open: !!S.open.mails, ontoggle: (e) => { S.open.mails = e.target.open; } }, h('summary', { 'data-key': 'mails' }, h('span', {}, t('demo.mails')), h('span', { class: 'count' }, String(box?.mails.length || 0))),
      h('p', { class: 'soft' }, t('demo.mails.about')),
      box?.waiting.map((who) => h('p', {}, button(t('demo.approve', { email: who }), async () => { await api('POST', '/demo/approve', { email: who }); await mails(); if (S.user) await whoAmI(); }))),
      box?.mails.map((m) => h('div', { class: 'mail' }, h('b', {}, m.subject), h('small', {}, m.to), h('pre', {}, m.text)))),
  ];

  // ---- the account ----
  const signOut = () => button(t('signout'), async () => { await api('POST', '/logout', {}).catch(() => {}); await left(); }, '', { 'data-key': 'signout' });
  const remove = () => h('section', {}, h('h2', {}, t('account.delete')), h('p', { class: 'soft' }, t('account.kept')),
    A.sure ? h('div', { class: 'ask' }, h('p', {}, t('account.sure')),
      button(t('account.yes'), async () => { try { await api('POST', '/account/delete', {}); await left(); } catch (err) { A.sure = false; A.gone = err.message; render(); } }, 'main', { 'data-key': 'a-yes' }),
      button(t('account.no'), () => { A.sure = false; render(); }, 'quiet', { 'data-key': 'a-delete' }))
      : button(t('account.delete'), () => { A.sure = true; A.gone = ''; render(); }, '', { 'data-key': 'a-delete' }),
    A.gone && h('p', { class: 'wrong', role: 'alert' }, t(A.gone)));
  return {
    open,
    clear: () => reset('signin', { v: {} }),
    get step() { return A.step; },
    fail(key) { reset('signin', { error: key }); },
    loadDemo: mails,
    signIn: () => [steps[A.step](), demo()],
    waiting() {
      if (A.step === 'opening' || A.invitation) return steps[A.step]();
      return [S.user.requested ? page(t('access.sent'), t('access.sentText'), h('p', { class: 'soft' }, t('account.stats')))
        : page(t('access.title'), t('access.text'), form([name(), message()], t('access.send'), async () => { await api('POST', '/access/request', { name: A.v.name, message: A.v.message || '' }); reset(); await whoAmI(); })),
      demo(), signOut(), remove()];
    },
    /** The own account; it asks the server once per visit for the address. */
    async loadAccount() { reset('account'); const mine = run; const info = await api('GET', '/account').catch(() => ({})); if (mine === run) { A.info = info; A.v.email = info.email || ''; render(); } },
    account: () => [
      h('section', {}, h('h2', {}, S.user.name), A.info && h('p', { class: 'soft' }, A.info.email || t('account.nc')), signOut()),
      A.info?.email && A.info.mail && h('section', {}, h('h2', {}, t('password.change')), A.note && h('p', { class: 'note', role: 'status' }, t(A.note)),
        form([forManager(), field(t('password.old'), input('old', { type: 'password', autocomplete: 'current-password', maxlength: 256 })), newPassword()], t('password.save'), async () => {
          await api('POST', '/mail/change', { old: A.v.old, password: A.v.password });
          Object.assign(A.v, { old: '', password: '' }); A.note = 'password.saved';
        })),
      push.settings(),
      h('section', {}, h('h2', {}, t('account.who')), h('p', { class: 'soft' }, t('account.stats'))),
      remove()],
  };
}
