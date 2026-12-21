import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('worker starts with private token helper, saves real events, retries identical donation request', async () => {
  const tempRoot = await realpath(tmpdir());
  const dir = await mkdtemp(join(tempRoot, 'soop-worker-test-'));
  try {
    const mockPath = join(dir, 'soop.mjs');
    await writeFile(mockPath, `
      import { EventEmitter } from 'node:events';
      const interval = globalThis.setInterval;
      globalThis.setInterval = (fn, ms) => interval(fn, ms === 5000 ? 20 : ms);
      let donationAttempts = 0;
      globalThis.fetch = async (url, options) => {
        if (!String(url).startsWith('https://rpc.test.invalid/rest/v1/rpc/')) throw new Error('Unexpected network access');
        const name = String(url).split('/').at(-1);
        const data = JSON.parse(options.body);
        console.log('TEST_RPC ' + JSON.stringify({name, data}));
        if (name === 'songpyeon_bridge_token_ok') return new Response('permission denied', {status:401});
        if (name === 'soop_chat_add_batch') return Response.json(true);
        if (name === 'soop_donation_report_gap') return Response.json({ok:true});
        if (name === 'soop_donation_record_batch') {
          if (++donationAttempts === 1) return new Response('transient test failure', {status:503});
          return Response.json({ok:true, duplicate_request:false, accepted:1, needs_review:1});
        }
        throw new Error('Unexpected RPC ' + name);
      };
      export const SoopChatEvent = Object.fromEntries(['RAW','CONNECT','ENTER_CHAT_ROOM','DISCONNECT',
        'CHAT','EMOTICON','VIEWER','EXIT','SUBSCRIBE','NOTIFICATION','TEXT_DONATION',
        'VIDEO_DONATION','AD_BALLOON_DONATION'].map(k => [k,k]));
      export class SoopClient {
        options = {userAgent:'test'};
        live = {detail:async () => ({CHANNEL:{RESULT:1,BNO:'123',CHATNO:'8202'}})};
        chat() {
          const c = new EventEmitter();
          c.liveDetail = {CHANNEL:{BNO:'123',CHATNO:'8202'}};
          c.handleMessage = async () => {};
          c.stopPingInterval = () => {};
          c.connect = async () => {
            c.ws = new EventEmitter(); c.ws.readyState = 1; c.ws.terminate = () => {};
            setTimeout(() => {
              c.emit('RAW'); c.emit('CONNECT');
              c.emit('ENTER_CHAT_ROOM', {streamerId:'test-streamer'});
              c.emit('CHAT', {userId:'test-viewer',username:'test',comment:'same'});
              c.emit('CHAT', {userId:'test-viewer',username:'test',comment:'same'});
              c.emit('TEXT_DONATION', {from:'test-viewer',fromUsername:'test',amount:'109'});
            }, 10);
          };
          return c;
        }
      }
      setTimeout(() => process.emit('SIGTERM'), 300);
    `);
    const loader = join(dir, 'loader.mjs');
    await writeFile(loader, `export async function resolve(s,c,next) {
      if(s==='soop-extension') return {url:${JSON.stringify(pathToFileURL(mockPath).href)},shortCircuit:true};
      return next(s,c);
    }`);
    const preload = `import {register} from 'node:module'; register(${JSON.stringify(pathToFileURL(loader).href)});`;
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
        fileURLToPath(new URL('../src/worker.mjs', import.meta.url))], {
        timeout: 5000,
        env: { ...process.env, SOOP_STREAMER_ID: 'test-streamer',
          SUPABASE_URL: 'https://rpc.test.invalid', SUPABASE_ANON_KEY: 'test-key',
          SOOP_BRIDGE_TOKEN: 'test-token', SOOP_DONATION_CAPTURE_ENABLED: 'true',
          SOOP_RECORD_BROADCAST_TIMES: 'false' },
      });
    const calls = stdout.split(/\r?\n/).filter(l => l.startsWith('TEST_RPC ')).map(l => JSON.parse(l.slice(9)));
    assert.equal(calls.some(c => c.name === 'songpyeon_bridge_token_ok'), false);
    const batch = calls.find(c => c.name === 'soop_chat_add_batch');
    assert.equal(batch.data.p_broadcast_no, '123');
    assert.equal(batch.data.p_rows[0].count, 2);
    assert.equal(batch.data.p_token, 'test-token');
    const donations = calls.filter(c => c.name === 'soop_donation_record_batch');
    assert.equal(donations.length, 2);
    assert.deepEqual(donations[0].data, donations[1].data);
    assert.equal(donations[0].data.p_events[0].amount, 109);
    assert.equal(donations[0].data.p_replay_risk, true);
    assert.match(stdout, /chat room joined: 123/);
    assert.match(stdout, /chat batch saved: 123, 1 users, 2 messages/);
    assert.match(stdout, /donation saved: 123, balloon, 109 units/);
  } finally {
    const resolved = await realpath(dir);
    if (dirname(resolved) !== tempRoot || !basename(resolved).startsWith('soop-worker-test-')) throw new Error('Unexpected test directory');
    await rm(resolved, { recursive:true, force:true });
  }
});

test('19+ switch mid-broadcast keeps the chat connection instead of ending the broadcast', async () => {
  const tempRoot = await realpath(tmpdir());
  const dir = await mkdtemp(join(tempRoot, 'soop-worker-test-'));
  try {
    const mockPath = join(dir, 'soop.mjs');
    await writeFile(mockPath, `
      import { EventEmitter } from 'node:events';
      const interval = globalThis.setInterval;
      globalThis.setInterval = (fn, ms) => interval(fn, ms === 5000 ? 20 : ms === 15000 ? 40 : ms);
      let polls = 0;
      let donationAttempts = 0;
      globalThis.fetch = async (url, options) => {
        if (String(url).startsWith('https://chapi.sooplive.co.kr/')) { console.log('TEST_STATION'); throw new Error('station unreachable in test'); }
        if (!String(url).startsWith('https://rpc.test.invalid/rest/v1/rpc/')) throw new Error('Unexpected network access');
        const name = String(url).split('/').at(-1);
        const data = JSON.parse(options.body);
        console.log('TEST_RPC ' + JSON.stringify({name, data}));
        if (name === 'songpyeon_bridge_token_ok') return new Response('permission denied', {status:401});
        if (name === 'soop_chat_add_batch') return Response.json(true);
        if (name === 'soop_donation_report_gap') return Response.json({ok:true});
        if (name === 'soop_donation_record_batch') {
          if (++donationAttempts === 1) return new Response('transient test failure', {status:503});
          return Response.json({ok:true, duplicate_request:false, accepted:1, needs_review:1});
        }
        throw new Error('Unexpected RPC ' + name);
      };
      export const SoopChatEvent = Object.fromEntries(['RAW','CONNECT','ENTER_CHAT_ROOM','DISCONNECT',
        'CHAT','EMOTICON','VIEWER','EXIT','SUBSCRIBE','NOTIFICATION','TEXT_DONATION',
        'VIDEO_DONATION','AD_BALLOON_DONATION'].map(k => [k,k]));
      export class SoopClient {
        options = {userAgent:'test'};
        live = {detail:async () => (++polls === 1 ? {CHANNEL:{RESULT:1,BNO:'123',CHATNO:'8202'}} : {CHANNEL:{RESULT:-6}})};
        chat() {
          const c = new EventEmitter();
          c.liveDetail = {CHANNEL:{BNO:'123',CHATNO:'8202'}};
          c.handleMessage = async () => {};
          c.stopPingInterval = () => {};
          c.connect = async () => {
            c.ws = new EventEmitter(); c.ws.readyState = 1; c.ws.terminate = () => {};
            setTimeout(() => {
              c.emit('RAW'); c.emit('CONNECT');
              c.emit('ENTER_CHAT_ROOM', {streamerId:'test-streamer'});
              c.emit('CHAT', {userId:'test-viewer',username:'test',comment:'same'});
              c.emit('CHAT', {userId:'test-viewer',username:'test',comment:'same'});
              c.emit('TEXT_DONATION', {from:'test-viewer',fromUsername:'test',amount:'109'});
            }, 10);
            const keep = setInterval(() => { c.emit('RAW'); c.emit('VIEWER', {}); }, 20); keep.unref?.();
          };
          return c;
        }
      }
      setTimeout(() => process.emit('SIGTERM'), 300);
    `);
    const loader = join(dir, 'loader.mjs');
    await writeFile(loader, `export async function resolve(s,c,next) {
      if(s==='soop-extension') return {url:${JSON.stringify(pathToFileURL(mockPath).href)},shortCircuit:true};
      return next(s,c);
    }`);
    const preload = `import {register} from 'node:module'; register(${JSON.stringify(pathToFileURL(loader).href)});`;
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
        fileURLToPath(new URL('../src/worker.mjs', import.meta.url))], {
        timeout: 5000,
        env: { ...process.env, SOOP_STREAMER_ID: 'test-streamer',
          SUPABASE_URL: 'https://rpc.test.invalid', SUPABASE_ANON_KEY: 'test-key',
          SOOP_BRIDGE_TOKEN: 'test-token', SOOP_DONATION_CAPTURE_ENABLED: 'true',
          SOOP_RECORD_BROADCAST_TIMES: 'false' },
      });
    assert.match(stdout, /chat room joined: 123/);
    assert.match(stdout, /TEST_STATION/);
    assert.match(stdout, /live status unavailable for 123 \(restricted, RESULT -6\); chat still receiving/);
    assert.doesNotMatch(stdout, /broadcast ended/);
    assert.equal((stdout.match(/chat room joined/g) ?? []).length, 1);
  } finally {
    const resolved = await realpath(dir);
    if (dirname(resolved) !== tempRoot || !basename(resolved).startsWith('soop-worker-test-')) throw new Error('Unexpected test directory');
    await rm(resolved, { recursive:true, force:true });
  }
});

test('real end is confirmed by the station API before the broadcast is closed', async () => {
  const tempRoot = await realpath(tmpdir());
  const dir = await mkdtemp(join(tempRoot, 'soop-worker-test-'));
  try {
    const mockPath = join(dir, 'soop.mjs');
    await writeFile(mockPath, `
      import { EventEmitter } from 'node:events';
      const interval = globalThis.setInterval;
      globalThis.setInterval = (fn, ms) => interval(fn, ms === 5000 ? 20 : ms === 15000 ? 40 : ms);
      let polls = 0;
      let donationAttempts = 0;
      globalThis.fetch = async (url, options) => {
        if (String(url).startsWith('https://chapi.sooplive.co.kr/')) { console.log('TEST_STATION'); return Response.json({station:{}, broad:null}); }
        if (!String(url).startsWith('https://rpc.test.invalid/rest/v1/rpc/')) throw new Error('Unexpected network access');
        const name = String(url).split('/').at(-1);
        const data = JSON.parse(options.body);
        console.log('TEST_RPC ' + JSON.stringify({name, data}));
        if (name === 'songpyeon_bridge_token_ok') return new Response('permission denied', {status:401});
        if (name === 'soop_chat_add_batch') return Response.json(true);
        if (name === 'soop_donation_report_gap') return Response.json({ok:true});
        if (name === 'soop_donation_record_batch') {
          if (++donationAttempts === 1) return new Response('transient test failure', {status:503});
          return Response.json({ok:true, duplicate_request:false, accepted:1, needs_review:1});
        }
        throw new Error('Unexpected RPC ' + name);
      };
      export const SoopChatEvent = Object.fromEntries(['RAW','CONNECT','ENTER_CHAT_ROOM','DISCONNECT',
        'CHAT','EMOTICON','VIEWER','EXIT','SUBSCRIBE','NOTIFICATION','TEXT_DONATION',
        'VIDEO_DONATION','AD_BALLOON_DONATION'].map(k => [k,k]));
      export class SoopClient {
        options = {userAgent:'test'};
        live = {detail:async () => (++polls === 1 ? {CHANNEL:{RESULT:1,BNO:'123',CHATNO:'8202'}} : {CHANNEL:{RESULT:0}})};
        chat() {
          const c = new EventEmitter();
          c.liveDetail = {CHANNEL:{BNO:'123',CHATNO:'8202'}};
          c.handleMessage = async () => {};
          c.stopPingInterval = () => {};
          c.connect = async () => {
            c.ws = new EventEmitter(); c.ws.readyState = 1; c.ws.terminate = () => {};
            setTimeout(() => {
              c.emit('RAW'); c.emit('CONNECT');
              c.emit('ENTER_CHAT_ROOM', {streamerId:'test-streamer'});
              c.emit('CHAT', {userId:'test-viewer',username:'test',comment:'same'});
              c.emit('CHAT', {userId:'test-viewer',username:'test',comment:'same'});
              c.emit('TEXT_DONATION', {from:'test-viewer',fromUsername:'test',amount:'109'});
            }, 10);
            const keep = setInterval(() => { c.emit('RAW'); c.emit('VIEWER', {}); }, 20); keep.unref?.();
          };
          return c;
        }
      }
      setTimeout(() => process.emit('SIGTERM'), 300);
    `);
    const loader = join(dir, 'loader.mjs');
    await writeFile(loader, `export async function resolve(s,c,next) {
      if(s==='soop-extension') return {url:${JSON.stringify(pathToFileURL(mockPath).href)},shortCircuit:true};
      return next(s,c);
    }`);
    const preload = `import {register} from 'node:module'; register(${JSON.stringify(pathToFileURL(loader).href)});`;
    const { stdout } = await promisify(execFile)(process.execPath,
      ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
        fileURLToPath(new URL('../src/worker.mjs', import.meta.url))], {
        timeout: 5000,
        env: { ...process.env, SOOP_STREAMER_ID: 'test-streamer',
          SUPABASE_URL: 'https://rpc.test.invalid', SUPABASE_ANON_KEY: 'test-key',
          SOOP_BRIDGE_TOKEN: 'test-token', SOOP_DONATION_CAPTURE_ENABLED: 'true',
          SOOP_RECORD_BROADCAST_TIMES: 'false' },
      });
    assert.match(stdout, /offline signal 1\/2 for 123 \(offline, station offline\)/);
    assert.match(stdout, /broadcast ended: 123/);
  } finally {
    const resolved = await realpath(dir);
    if (dirname(resolved) !== tempRoot || !basename(resolved).startsWith('soop-worker-test-')) throw new Error('Unexpected test directory');
    await rm(resolved, { recursive:true, force:true });
  }
});
