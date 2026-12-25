import test from 'node:test';
import assert from 'node:assert/strict';
import { liveStatus, stationBroadcast } from '../src/collector.mjs';
import { SoopLogin } from '../src/soop-login.mjs';

test('only RESULT 0 means offline; other non-live results are restricted, not ended', () => {
  assert.deepEqual(liveStatus({ RESULT: 1, BNO: '299418541' }), { state: 'live', bno: '299418541' });
  assert.deepEqual(liveStatus({ RESULT: 0 }), { state: 'offline', result: 0 });
  assert.deepEqual(liveStatus({ RESULT: -6 }), { state: 'restricted', result: -6 });
  assert.equal(liveStatus(undefined).state, 'restricted');
});

test('station API distinguishes live, offline and unknown', () => {
  assert.deepEqual(stationBroadcast({ broad: { broad_no: 299418541 } }), { known: true, bno: '299418541' });
  assert.deepEqual(stationBroadcast({ broad: null, station: {} }), { known: true, bno: null });
  assert.deepEqual(stationBroadcast({ station: {} }), { known: false, bno: null });
  assert.deepEqual(stationBroadcast(null), { known: false, bno: null });
});

test('login is optional, rate limited after failure, and re-login is throttled', async () => {
  let clock = 0, calls = 0, fail = true;
  const logs = [];
  const login = new SoopLogin({ userId: 'bot', password: 'secret-pw', now: () => clock,
    log: m => logs.push(m), signIn: async () => { calls++; if (fail) throw new Error('bad'); return { AuthTicket: 't' }; } });
  assert.equal(new SoopLogin({ signIn: async () => ({}) }).enabled, false);
  assert.equal(await login.ensure(), null);
  assert.equal(await login.ensure(), null);
  assert.equal(calls, 1);
  fail = false;
  clock += 10 * 60_000;
  assert.deepEqual(await login.ensure(), { AuthTicket: 't' });
  assert.equal(calls, 2);
  login.invalidate();
  await login.ensure();
  assert.equal(calls, 2, 'no re-login right after a successful login');
  clock += 10 * 60_000;
  login.invalidate();
  await login.ensure();
  assert.equal(calls, 3);
  assert.equal(logs.some(m => m.includes('secret-pw')), false);
});

test('soopSignIn returns the cookie shape and reports RESULT on failure without the password', async () => {
  const ok = async () => new Response('{"RESULT":1}', { headers: { 'set-cookie': 'AuthTicket=abc; path=/, _au=u1; path=/, isBbs=1; path=/' } });
  const { soopSignIn } = await import('../src/soop-login.mjs');
  assert.deepEqual(await soopSignIn(ok, 'bot', 'pw'), { AuthTicket: 'abc', _au: 'u1', isBbs: 1 });
  const bad = async () => Response.json({ RESULT: -3, MSG: 'x' });
  await assert.rejects(soopSignIn(bad, 'bot', 'secret-pw'), err => /RESULT -3/.test(err.message) && !err.message.includes('secret-pw'));
});

test('forceRefresh re-logs in after a failed join, throttled; routine refresh waits while joined', async () => {
  let clock = 0, calls = 0;
  const login = new SoopLogin({ userId: 'bot', password: 'pw', now: () => clock, log: () => {},
    maxAgeMs: 6 * 3600_000, signIn: async () => { calls++; return { AuthTicket: `t${calls}` }; } });
  await login.ensure();
  assert.equal(login.forceRefresh(), false, 'too soon after login');
  clock += 2 * 60_000;
  assert.equal(login.forceRefresh(), true);
  assert.equal((await login.ensure()).AuthTicket, 't2');
  clock += 7 * 3600_000;
  assert.equal((await login.ensure({ keep: true })).AuthTicket, 't2', 'no routine re-login while joined');
  assert.equal((await login.ensure()).AuthTicket, 't3');
});
