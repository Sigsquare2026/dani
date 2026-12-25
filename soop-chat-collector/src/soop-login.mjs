const COOKIE_NAMES = ['AbroadChk', 'AbroadVod', 'AuthTicket', 'BbsTicket', 'RDB', 'UserTicket',
  '_au', '_au3rd', '_ausa', '_ausb', 'isBbs'];

// Same request and cookie shape as soop-extension's auth.signIn, but a failed
// login reports SOOP's RESULT code (never the password) so the cause can be
// told apart: wrong password, extra verification, blocked login, etc.
export async function soopSignIn(fetchFn, userId, password) {
  const form = new FormData();
  form.append('szWork', 'login');
  form.append('szType', 'json');
  form.append('szUid', userId);
  form.append('szPassword', password);
  const response = await fetchFn('https://login.sooplive.co.kr/app/LoginAction.php', { method: 'POST', body: form });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  const header = response.headers.get('set-cookie') ?? '';
  const cookie = {};
  for (const name of COOKIE_NAMES) {
    const match = header.match(new RegExp(`${name}=([^;]+)`));
    if (match) cookie[name] = match[1];
  }
  if (!cookie.AuthTicket) {
    const detail = body && typeof body === 'object'
      ? `RESULT ${body.RESULT ?? '?'}; fields ${Object.keys(body).slice(0, 12).join(',')}`
      : `non-JSON body (${text.length} bytes)`;
    throw new Error(`HTTP ${response.status}, no AuthTicket, ${detail}`);
  }
  cookie.isBbs = Number(cookie.isBbs ?? 0);
  return cookie;
}

// Optional SOOP login for a dedicated, adult-verified collector account.
// Without it, player_live_api hides age-restricted (19+) broadcasts and the
// chat room cannot be joined. Logins are rate limited so a wrong password or
// an extra-verification prompt cannot lock the account with rapid retries.
export class SoopLogin {
  constructor({ signIn, userId, password, log = console.log, now = Date.now,
    retryMs = 10 * 60_000, maxAgeMs = 6 * 3600_000 }) {
    Object.assign(this, { signIn, log, now, retryMs, maxAgeMs });
    this.userId = String(userId ?? '').trim();
    this.password = String(password ?? '');
    this.cookie = null;
    this.loggedInAt = 0;
    this.nextAttemptAt = 0;
    this.pending = null;
    this.failures = 0;
    this.stale = false;
  }

  get enabled() { return Boolean(this.userId && this.password); }

  // keep: a chat room is joined with the current ticket. A routine refresh
  // then waits, because a new login can end the joined session (seen on
  // 2026-12-21: disconnects began minutes after the 6-hour re-login).
  async ensure({ keep = false } = {}) {
    if (!this.enabled) return null;
    const now = this.now();
    if (this.cookie && !this.stale && (keep || now - this.loggedInAt < this.maxAgeMs)) return this.cookie;
    if (now < this.nextAttemptAt) return this.cookie;
    this.pending ??= this.login().finally(() => { this.pending = null; });
    return this.pending;
  }

  async login() {
    try {
      const cookie = await this.signIn(this.userId, this.password);
      if (!cookie?.AuthTicket) throw new Error('login response had no AuthTicket');
      this.cookie = cookie;
      this.loggedInAt = this.now();
      this.stale = false;
      this.failures = 0;
      this.log('SOOP login ok (collector account)');
    } catch (error) {
      this.failures++;
      this.nextAttemptAt = this.now() + this.retryMs;
      // Never print the password or cookie values.
      this.log(`SOOP login failed (${this.failures}x): ${error?.message ?? error}; retry in ${Math.round(this.retryMs / 60_000)}min`);
    }
    return this.cookie;
  }

  // The live API still hides the broadcast while logged in: the session may
  // have expired. Re-login at most once per retry window.
  invalidate() {
    if (!this.enabled || !this.cookie) return;
    if (this.now() - this.loggedInAt < this.retryMs) return;
    this.stale = true;
  }

  // The chat server ignored a JOIN sent with this cookie: the ticket is
  // likely dead (for example the account signed in elsewhere). Log in again
  // soon, but never more than once per minIntervalMs, and never inside the
  // back-off that follows a failed login.
  forceRefresh(minIntervalMs = 2 * 60_000) {
    if (!this.enabled || !this.cookie) return false;
    if (this.now() - this.loggedInAt < minIntervalMs) return false;
    this.stale = true;
    return true;
  }

  snapshot() {
    if (!this.enabled) return 'off';
    return this.cookie ? 'logged-in' : `failed x${this.failures}`;
  }
}
