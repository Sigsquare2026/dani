import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ChatSession } from '../src/chat-session.mjs';

const events = Object.fromEntries(['RAW', 'CONNECT', 'ENTER_CHAT_ROOM', 'DISCONNECT', 'CHAT',
  'EMOTICON', 'VIEWER', 'EXIT', 'SUBSCRIBE', 'NOTIFICATION', 'TEXT_DONATION',
  'VIDEO_DONATION', 'AD_BALLOON_DONATION'].map(k => [k, k]));

function fixture() {
  let clock = 0;
  const connections = [], chats = [], donations = [], gaps = [];
  let connectHook, malformed = false;
  const client = { chat() {
    const c = new EventEmitter();
    c.liveDetail = { CHANNEL: { BNO: '123', CHATNO: '8202' } };
    c.handleMessage = async () => { if (malformed) throw new Error('malformed packet'); };
    c.connect = async () => {
      if (connectHook) await connectHook(c);
      c.ws = new EventEmitter();
      c.ws.readyState = 1;
      c.ws.terminate = () => { c.wsTerminated = true; };
    };
    c.stopPingInterval = () => { c.pingStopped = true; };
    connections.push(c);
    return c;
  } };
  const session = new ChatSession({ client, events, streamerId: 'dani', now: () => clock,
    log: () => {}, onChat: (...args) => chats.push(args),
    onDonation: (...args) => donations.push(args), onGap: (...args) => gaps.push(args) });
  return { session, connections, chats, donations, gaps,
    advance: ms => { clock += ms; }, hook: fn => { connectHook = fn; },
    breakPackets: () => { malformed = true; },
    join: c => { c.emit('RAW'); c.emit('ENTER_CHAT_ROOM', { streamerId: 'dani' }); },
  };
}

test('OPEN/CONNECT without room acknowledgement times out and reconnects', async () => {
  const f = fixture();
  await f.session.ensure('123');
  const old = f.connections[0];
  old.emit('CONNECT');
  old.emit('CHAT', { userId: 'before-join' });
  f.advance(30_000);
  f.session.check();
  assert.equal(f.gaps.length, 1);
  assert.equal(old.wsTerminated, true);
  assert.equal(old.pingStopped, true);
  assert.equal(f.chats.length, 0);
  await f.session.ensure('123');
  assert.equal(f.connections.length, 1);
  f.advance(1000);
  await f.session.ensure('123');
  const fresh = f.connections[1];
  f.join(fresh);
  old.emit('CHAT', { userId: 'stale' });
  old.emit('TEXT_DONATION', { amount: 500 });
  old.emit('DISCONNECT');
  fresh.emit('CHAT', { userId: 'same', comment: 'ㅋㅋ' });
  fresh.emit('CHAT', { userId: 'same', comment: 'ㅋㅋ' });
  assert.equal(f.chats.length, 2);
  assert.equal(f.donations.length, 0);
  assert.equal(f.session.current.connection, fresh);
  assert.equal(f.gaps.length, 1);
});

test('incoming packet timeout works even though WebSocket stays OPEN', async () => {
  const f = fixture();
  await f.session.ensure('123');
  f.join(f.connections[0]);
  f.advance(120_000);
  f.session.check();
  assert.equal(f.session.current, null);
  assert.match(f.gaps[0][1], /no incoming packets/);
});

test('keepalive-only traffic cannot keep an abandoned room healthy', async () => {
  const f = fixture();
  await f.session.ensure('123');
  const c = f.connections[0];
  f.join(c);
  for (let i = 0; i < 3; i++) {
    f.advance(60_000);
    c.emit('RAW');
    f.session.check();
  }
  assert.match(f.gaps[0][1], /no room events/);
});

test('viewer events keep a quiet room healthy without any chats or donations', async () => {
  const f = fixture();
  await f.session.ensure('123');
  const c = f.connections[0];
  f.join(c);
  for (let i = 0; i < 10; i++) {
    f.advance(60_000);
    c.emit('RAW'); c.emit('VIEWER');
    f.session.check();
  }
  assert.equal(f.gaps.length, 0);
  assert.equal(f.session.snapshot().state, 'joined');
});

test('all donation types retain the BNO and replay window starts on room entry', async () => {
  const f = fixture();
  await f.session.ensure('123');
  const c = f.connections[0];
  c.emit('CONNECT');
  f.advance(20_000);
  f.join(c);
  f.advance(15_000);
  for (const e of ['TEXT_DONATION', 'VIDEO_DONATION', 'AD_BALLOON_DONATION']) c.emit(e, { amount: 10 });
  assert.deepEqual(f.donations.map(x => x.slice(1)), [
    ['balloon', '123', true], ['video', '123', true], ['adballoon', '123', true],
  ]);
  f.advance(15_000);
  c.emit('TEXT_DONATION', { amount: 10 });
  assert.equal(f.donations[3][3], false);
});

test('mismatched room acknowledgement and not-ready room are rejected', async () => {
  const f = fixture();
  await f.session.ensure('123');
  f.connections[0].emit('ENTER_CHAT_ROOM', { streamerId: 'other' });
  assert.match(f.gaps[0][1], /acknowledgement mismatch/);
  f.advance(1000);
  f.hook(c => { c.liveDetail.CHANNEL.CHATNO = '0'; });
  await f.session.ensure('123');
  assert.match(f.gaps[1][1], /not ready/);
});

test('wrong BNO returned by connect is never attributed to the requested broadcast', async () => {
  const f = fixture();
  f.hook(c => { c.liveDetail.CHANNEL.BNO = '124'; });
  await f.session.ensure('123');
  assert.equal(f.session.current, null);
  f.connections[0].emit('CHAT', { userId: 'wrong-broadcast' });
  assert.equal(f.chats.length, 0);
});

test('close before CONNECT disposes ping timer and opening socket', async () => {
  const f = fixture();
  await f.session.ensure('123');
  const c = f.connections[0];
  c.ws.emit('close', 1006);
  assert.equal(c.pingStopped, true);
  assert.equal(c.wsTerminated, true);
  assert.equal(f.session.current, null);
});

test('cancelled async connect cannot leave a late socket running', async () => {
  const f = fixture();
  let release;
  f.hook(() => new Promise(resolve => { release = resolve; }));
  const opening = f.session.ensure('123');
  f.session.stop();
  release();
  await opening;
  assert.equal(f.connections[0].wsTerminated, true);
  assert.equal(f.connections[0].pingStopped, true);
  assert.equal(f.session.current, null);
  assert.equal(f.gaps.length, 0);
});

test('repeated connection failures back off, capped at 30 seconds', async () => {
  const f = fixture();
  f.hook(async () => { throw new Error('network down'); });
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    await f.session.ensure('123');
    assert.equal(f.session.snapshot().retryInMs, delay);
    f.advance(delay);
  }
  assert.equal(f.gaps.length, 7);
});

test('parser rejection reconnects instead of becoming an unhandled rejection', async () => {
  const f = fixture();
  await f.session.ensure('123');
  f.breakPackets();
  await f.connections[0].handleMessage({ data: 'malformed' });
  assert.equal(f.session.current, null);
  assert.match(f.gaps[0][1], /packet parsing failed/);
});

test('socket error retires current connection without accepting its later events', async () => {
  const f = fixture();
  await f.session.ensure('123');
  const c = f.connections[0];
  f.join(c);
  c.ws.emit('error', new Error('network error'));
  c.emit('CHAT', { userId:'late' });
  assert.equal(f.chats.length, 0);
  assert.equal(f.session.current, null);
  assert.match(f.gaps[0][1], /socket error/);
});

test('join timeout reports whether the account ticket was used, and join success is reported', async () => {
  let clock = 0;
  const seen = [];
  const client = { chat() {
    const c = new EventEmitter();
    c.liveDetail = { CHANNEL: { BNO: '123', CHATNO: '8202' } };
    c.handleMessage = async () => {};
    c.connect = async () => { c.ws = new EventEmitter(); c.ws.readyState = 1; c.ws.terminate = () => {}; };
    c.stopPingInterval = () => {};
    seen.push(['created', c.cookie ?? null]);
    setImmediate(() => seen.push(['cookie', c.cookie?.AuthTicket ?? null]));
    return Object.assign(c, { _created: true });
  } };
  let cookie = { AuthTicket: 'old' };
  const session = new ChatSession({ client, events, streamerId: 'dani', now: () => clock, log: () => {},
    onChat() {}, onDonation() {}, onGap() {}, getCookie: () => cookie,
    onJoinTimeout: (bno, used) => { seen.push(['timeout', used]); cookie = null; },
    onJoined: (bno, used) => seen.push(['joined', used]) });
  await session.ensure('123');
  clock += 30_000;
  session.check();
  clock += 1000;
  await session.ensure('123');
  session.current.connection.emit('RAW');
  session.current.connection.emit('ENTER_CHAT_ROOM', { streamerId: 'dani' });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(seen.filter(e => e[0] === 'timeout' || e[0] === 'joined'), [['timeout', true], ['joined', false]]);
});
