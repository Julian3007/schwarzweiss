// Sign-in with Nextcloud: Nextcloud's built-in OAuth 2.0 client, as in Zahlma and Werkstatt.
// Only members of the Nextcloud group `schwarzweiss` get in; the membership is checked at every sign-in.
// message: what the phone is told ('group' or 'error'); reason: a short cause for the log, never a value;
// codeOk: Nextcloud took the code, so it doesn't count as a failed one there.
export class NextcloudError extends Error {
  constructor(message, reason = message, codeOk = false) { super(message); this.reason = reason; this.codeOk = codeOk; }
}

export function createNextcloud({ url, clientId, clientSecret, redirectUrl, group = 'schwarzweiss', fetch: get = fetch }) {
  const base = url.replace(/\/+$/, '');
  return {
    authorizeUrl(state) {
      const u = new URL(`${base}/index.php/apps/oauth2/authorize`);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUrl);
      u.searchParams.set('state', state);
      return u.toString();
    },
    // The Nextcloud user behind an authorization code: { id, name, lang }. Throws 'group' or 'error'.
    async user(code) {
      const token = await get(`${base}/index.php/apps/oauth2/api/v1/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUrl, client_id: clientId, client_secret: clientSecret }).toString(),
        signal: AbortSignal.timeout(15000),
      });
      const body = await token.json().catch(() => ({}));
      const access = token.ok ? body.access_token : null;
      if (!access) throw new NextcloudError('error', `token ${token.status} ${String(body.error || 'no-token').replace(/[^\w-]/g, '').slice(0, 40)}`);
      const res = await get(`${base}/ocs/v2.php/cloud/user?format=json`, {
        headers: { Authorization: `Bearer ${access}`, 'OCS-APIRequest': 'true' }, signal: AbortSignal.timeout(15000),
      });
      const data = res.ok ? (await res.json().catch(() => null))?.ocs?.data : null;
      if (!data?.id) throw new NextcloudError('error', `user ${res.status}`, true);
      // Group ids compared without case: a group made as "Schwarzweiß" in the web UI still counts.
      const wanted = group.trim().toLowerCase();
      if (!Array.isArray(data.groups) || !data.groups.some((g) => String(g).trim().toLowerCase() === wanted)) throw new NextcloudError('group', `not in group ${group} (${data.groups?.length ?? 0} groups)`, true);
      return { id: String(data.id), name: String(data.displayname || data.id).slice(0, 40), lang: String(data.language || '').slice(0, 2) };
    },
  };
}
