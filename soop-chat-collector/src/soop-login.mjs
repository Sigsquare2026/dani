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

  async ensure() {
    if (!this.enabled) return null;
    const now = this.now();
    if (this.cookie && !this.stale && now - this.loggedInAt < this.maxAgeMs) return this.cookie;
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

  snapshot() {
    if (!this.enabled) return 'off';
    return this.cookie ? 'logged-in' : `failed x${this.failures}`;
  }
}
