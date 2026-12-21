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
