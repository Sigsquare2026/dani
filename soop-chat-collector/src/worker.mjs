import { randomUUID } from 'node:crypto';
import { Counter, broadcastDate, donationRow, liveStatus, soopStartForBroadcast, stationBroadcast } from './collector.mjs';
import { ChatSession } from './chat-session.mjs';
import { SoopLogin, soopSignIn } from './soop-login.mjs';

const streamerId = process.env.SOOP_STREAMER_ID?.trim();
const apiUrl = process.env.SUPABASE_URL?.replace(/\/$/, '');
const apiKey = process.env.SUPABASE_ANON_KEY;
const bridgeToken = process.env.SOOP_BRIDGE_TOKEN;
if (!streamerId || !apiUrl || !apiKey || !bridgeToken) {
  console.error('Required: SOOP_STREAMER_ID, SUPABASE_URL, SUPABASE_ANON_KEY, SOOP_BRIDGE_TOKEN');
  process.exit(1);
}
const { SoopClient, SoopChatEvent } = await import('soop-extension');
const client = new SoopClient();
// Bound both the live-status poll and the dependency's second request during
// connect(), so one hung HTTP request cannot permanently hold the polling lock.
client.fetch = (url, options = {}) => fetch(url, {
  ...options,
  headers: { 'User-Agent': client.options.userAgent, ...options.headers },
  signal: options.signal ?? AbortSignal.timeout(10_000),
});
const login = new SoopLogin({
  signIn: (id, password) => soopSignIn(client.fetch, id, password),
  userId: process.env.SOOP_LOGIN_ID, password: process.env.SOOP_LOGIN_PASSWORD,
});
// Every live-status lookup (our poll and soop-extension's connect()) uses the
// collector account's cookie when one is configured.
// After repeated join failures with the account, one attempt is made as a
// guest: a non-19+ room accepts a logged-out JOIN even when the account's
// ticket is broken.
let guestAttempt = false;
let joinFailures = 0;
const chatCookie = () => (guestAttempt ? null : login.cookie);
const rawLiveDetail = client.live.detail.bind(client.live);
client.live.detail = (id, cookie = chatCookie(), ...rest) => rawLiveDetail(id, cookie, ...rest);
// Polls in a row that did not show the active broadcast. A single bad answer
// (19+ switch, API hiccup) must not end a broadcast whose chat is still alive.
let offlineStreak = 0;
const OFFLINE_CONFIRMED_POLLS = 2;   // station API also says offline: ~30s
const OFFLINE_UNCONFIRMED_POLLS = 8; // station unreachable and chat silent: ~2min
const restrictedLogged = new Set();
const counter = new Counter();
let active = null;
let stopping = false;
let polling = false;
let flushing = false;
let outbox = [];
let firstObservation = true;
let lastChatSaveAt = null;
let lastDonationSaveAt = null;
const recordBroadcastTimes = process.env.SOOP_RECORD_BROADCAST_TIMES === 'true';
const captureDonations = process.env.SOOP_DONATION_CAPTURE_ENABLED === 'true';
const pendingDetections = new Map();
let savingDetections = false;
let resolvingStart = false;
let donationPending = [];
let donationOutbox = [];
let savingDonations = false;
const donationGaps = new Map();
const reportedDonationGaps = new Set();
let reportingDonationGaps = false;
const chat = new ChatSession({ client, events: SoopChatEvent, streamerId,
  onChat: (event, bno) => { if (active?.bno === bno) counter.add(event, bno); },
  onDonation: receiveDonation,
  onGap: queueDonationGap,
  getCookie: chatCookie,
  onJoinTimeout: (bno, usedCookie) => {
    joinFailures++;
    if (!login.enabled) return;
    if (usedCookie) {
      // Fresh ticket first; if a fresh ticket also fails, try once as guest.
      if (login.forceRefresh()) console.log(`room join timed out with account ticket for ${bno}; logging in again`);
      else if (joinFailures >= 2) guestAttempt = true;
    } else {
      guestAttempt = false;
    }
  },
  onJoined: () => { joinFailures = 0; guestAttempt = false; },
});

function kstTime(when) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(when);
}

async function saveDetections() {
  if (!recordBroadcastTimes || savingDetections) return;
  savingDetections = true;
  try {
    for (const [bno, entry] of pendingDetections) {
      try {
        const saved = await rpc('soop_chat_record_start', {
          p_token: bridgeToken, p_broadcast_no: bno,
          p_detected_at: entry.detectedAt, p_soop_started_at: entry.startedAt,
        });
        if (saved !== true) throw new Error('soop_chat_record_start returned an unexpected result');
        if (pendingDetections.get(bno) === entry) pendingDetections.delete(bno);
        console.log(`broadcast time saved: ${bno}, ${entry.startedAt ? `SOOP ${kstTime(new Date(entry.startedAt))}` : `detected ${kstTime(new Date(entry.detectedAt))}`} KST`);
      } catch (error) {
        console.error(`broadcast detection save failed: ${bno}, ${error.message}`);
        break;
      }
    }
  } finally { savingDetections = false; }
}

async function fetchStation() {
  const response = await fetch(`https://chapi.sooplive.co.kr/api/${encodeURIComponent(streamerId)}/station`, {
    headers: { 'User-Agent': client.options.userAgent },
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error(`station HTTP ${response.status}`);
  return response.json();
}

// Second opinion when player_live_api does not show a live broadcast.
async function stationCheck() {
  try { return stationBroadcast(await fetchStation()); }
  catch (error) {
    console.error('SOOP station check failed:', error.message);
    return { known: false, bno: null };
  }
}

async function endBroadcast() {
  chat.stop();
  await flush();
  await flushDonations();
  console.log(`broadcast ended: ${active.bno}`);
  active = null;
  offlineStreak = 0;
}

async function resolveSoopStart() {
  const target = active;
  if (!target || target.startedAt || resolvingStart || stopping) return;
  resolvingStart = true;
  try {
    const station = await fetchStation();
    const startedAt = soopStartForBroadcast(station, target.bno);
    if (!startedAt) {
      if (!target.startWarningLogged) {
        console.log(`SOOP start time unavailable for ${target.bno}; will retry while live`);
        target.startWarningLogged = true;
      }
      return;
    }
    target.startedAt = startedAt;
    target.date = broadcastDate(new Date(startedAt));
    for (const entry of [...donationPending, ...donationOutbox]) {
      if (entry.broadcast_no === target.bno) entry.broadcast_date = target.date;
    }
    console.log(`SOOP broadcast started: ${target.bno}, ${kstTime(new Date(startedAt))} KST`);
    if (target.afterStartup && new Date(target.detectedAt) - new Date(startedAt) > 60_000) {
      queueDonationGap(target.bno, '방송 도중 수집기가 시작되었습니다. 시작 전 채팅·후원 누락 구간을 확인해 주세요.');
    }
    if (recordBroadcastTimes) {
      pendingDetections.set(target.bno, { detectedAt: target.detectedAt, startedAt });
      void saveDetections();
    }
  } catch (error) {
    if (!target.startWarningLogged) {
      console.error(`SOOP start time lookup failed: ${target.bno}, ${error.message}`);
      target.startWarningLogged = true;
    }
  } finally { resolvingStart = false; }
}

async function rpc(name, data) {
  const response = await fetch(`${apiUrl}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: { apikey: apiKey, Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(data), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status} ${String(await response.text()).slice(0, 240)}`);
  return response.json();
}

function queueDonationGap(bno, reason) {
  if (!captureDonations || !bno || reportedDonationGaps.has(bno) || donationGaps.has(bno)) return;
  donationGaps.set(bno, reason);
  void reportDonationGaps();
}

async function reportDonationGaps() {
  if (reportingDonationGaps) return;
  reportingDonationGaps = true;
  try {
    for (const [bno, reason] of donationGaps) {
      try {
        const result = await rpc('soop_donation_report_gap', {
          p_token: bridgeToken, p_broadcast_no: bno, p_reason: reason,
        });
        if (result?.ok !== true) throw new Error('soop_donation_report_gap returned an unexpected result');
        reportedDonationGaps.add(bno);
        donationGaps.delete(bno);
        console.log(`donation review alert saved: ${bno}`);
      } catch (error) {
        console.error(`donation review alert failed: ${bno}, ${error.message}`);
        break;
      }
    }
  } finally { reportingDonationGaps = false; }
}

function receiveDonation(event, type, bno, replayRisk) {
  if (!captureDonations || active?.bno !== bno) return;
  const row = donationRow(event, type, bno);
  if (!row) {
    console.error(`invalid SOOP ${type} donation for ${bno}`);
    queueDonationGap(bno, '후원 이벤트의 아이디 또는 개수를 읽지 못했습니다.');
    return;
  }
  // One event per request. The UUID survives HTTP retries, while separate
  // consecutive donations always get separate request IDs.
  const requestId = randomUUID();
  donationPending.push({
    request_id: requestId, broadcast_no: bno,
    broadcast_date: active.date,
    // This is a collector-generated key, not a SOOP transaction ID. It only
    // protects retries of the same observed event, not replay on reconnect.
    event: { ...row, source_event_key: `collector:${requestId}` },
    replay_risk: replayRisk,
  });
  void flushDonations();
}

async function flushDonations() {
  if (!captureDonations || savingDonations) return;
  savingDonations = true;
  try {
    if (donationPending.length) {
      donationOutbox.push(...donationPending);
      donationPending = [];
    }
    while (donationOutbox.length) {
      const entry = donationOutbox[0];
      const result = await rpc('soop_donation_record_batch', {
        p_token: bridgeToken, p_request_id: entry.request_id,
        p_broadcast_no: entry.broadcast_no, p_broadcast_date: entry.broadcast_date,
        p_events: [entry.event], p_replay_risk: entry.replay_risk,
      });
      if (result?.ok !== true || typeof result.duplicate_request !== 'boolean') {
        throw new Error('soop_donation_record_batch returned an unexpected result');
      }
      if (!result.duplicate_request && result.accepted !== 1) {
        queueDonationGap(entry.broadcast_no, '후원 저장 RPC에서 해당 이벤트가 반영되지 않았습니다.');
      }
      console.log(`donation ${result.duplicate_request ? 'already saved' : 'saved'}: ${entry.broadcast_no}, ${entry.event.donation_type}, ${entry.event.amount} units, review ${result.needs_review ?? 0}`);
      lastDonationSaveAt = new Date().toISOString();
      donationOutbox.shift();
    }
  } catch (error) {
    console.error('donation save failed, retrying same request:', error.message);
    queueDonationGap(donationOutbox[0]?.broadcast_no, '후원 저장 요청이 실패했거나 응답을 확인하지 못했습니다.');
  } finally { savingDonations = false; }
}

async function flush() {
  if (flushing) return;
  flushing = true;
  try {
    const rows = counter.take();
    if (rows.length) {
      const groups = new Map();
      for (const row of rows) groups.set(row.bno, [...(groups.get(row.bno) ?? []), row]);
      for (const [bno, group] of groups) {
        outbox.push({ batch_id: randomUUID(), broadcast_no: bno, broadcast_date: active?.bno === bno ? active.date : broadcastDate(new Date()), rows: group.map(({ user_id, nickname, count }) => ({ user_id, nickname, count })) });
      }
    }
    while (outbox.length) {
      const batch = outbox[0];
      const saved = await rpc('soop_chat_add_batch', { p_token: bridgeToken, p_batch_id: batch.batch_id, p_broadcast_no: batch.broadcast_no, p_broadcast_date: batch.broadcast_date, p_rows: batch.rows });
      if (saved !== true && saved !== false) throw new Error('soop_chat_add_batch returned an unexpected result');
      console.log(`chat batch ${saved ? 'saved' : 'already saved'}: ${batch.broadcast_no}, ${batch.rows.length} users, ${batch.rows.reduce((sum, row) => sum + row.count, 0)} messages`);
      lastChatSaveAt = new Date().toISOString();
      outbox.shift();
    }
  } catch (error) {
    console.error('batch save failed, retrying same batch:', error.message);
  } finally { flushing = false; }
}

async function poll() {
  if (polling || stopping) return;
  polling = true;
  try {
    await login.ensure({ keep: chat.isReceiving() && !guestAttempt });
    const info = await client.live.detail(streamerId);
    if (stopping) return;
    const status = liveStatus(info?.CHANNEL);
    const observedAt = new Date();
    const afterStartup = firstObservation;
    firstObservation = false;
    let bno = status.state === 'live' ? status.bno : null;
    let station = null;
    if (!bno && (active || status.state === 'restricted')) {
      station = await stationCheck();
      if (stopping) return;
      if (station.bno) {
        bno = station.bno;
        if (status.state === 'restricted') {
          login.invalidate();
          if (!restrictedLogged.has(bno)) {
            restrictedLogged.add(bno);
            console.log(`live API hides broadcast ${bno} (RESULT ${status.result}); station API says live. `
              + (login.enabled ? 'Using collector account login.' : 'Likely 19+: set SOOP_LOGIN_ID/SOOP_LOGIN_PASSWORD (adult-verified account) so the chat room can be joined.'));
          }
        }
      }
    }
    if (!bno) {
      if (!active) return;
      offlineStreak++;
      const confirmed = station?.known === true;
      const needed = confirmed ? OFFLINE_CONFIRMED_POLLS : OFFLINE_UNCONFIRMED_POLLS;
      if (!confirmed && chat.isReceiving()) {
        if (offlineStreak === 1) console.log(`live status unavailable for ${active.bno} (${status.state}, RESULT ${status.result ?? '-'}); chat still receiving, keeping broadcast`);
        return;
      }
      if (offlineStreak < needed) {
        console.log(`offline signal ${offlineStreak}/${needed} for ${active.bno} (${status.state}, station ${confirmed ? 'offline' : 'unknown'})`);
        return;
      }
      await endBroadcast();
      return;
    }
    if (offlineStreak && active?.bno === bno) console.log(`broadcast ${bno} still live; offline signals cleared`);
    offlineStreak = 0;
    if (!active || active.bno !== bno) {
      chat.stop();
      if (active) {
        await flush();
        await flushDonations();
      }
      const detectedAt = observedAt;
      active = { bno, date: broadcastDate(detectedAt), detectedAt: detectedAt.toISOString(), startedAt: null, afterStartup };
      if (recordBroadcastTimes) pendingDetections.set(bno, { detectedAt: active.detectedAt, startedAt: null });
      console.log(`broadcast detected: ${bno}, ${kstTime(detectedAt)} KST (collector detection time)`);
      void saveDetections();
    }
    void resolveSoopStart();
    if (!stopping) await chat.ensure(bno);
  } catch (error) { console.error('SOOP poll/connect:', error.message); }
  finally { polling = false; }
}

const timers = [
  setInterval(() => { void poll(); }, 15000),
  setInterval(() => { void flush(); }, 5000),
  setInterval(() => { void flushDonations(); }, 5000),
  setInterval(() => { void reportDonationGaps(); }, 15000),
  setInterval(() => { void saveDetections(); }, 15000),
  setInterval(() => {
    chat.check();
    if (active && !chat.current && Date.now() >= chat.retryAt) void poll();
  }, 1000),
  setInterval(() => console.log('collector health:', JSON.stringify({
    broadcast: active?.bno ?? null, login: login.snapshot(), offlineStreak, connection: active ? chat.snapshot() : { state: 'offline' },
    pendingChatBatches: outbox.length, pendingDonations: donationPending.length + donationOutbox.length,
    lastChatSaveAt, lastDonationSaveAt,
  })), 60000),
];
// This helper is private to the database. Each public collection RPC validates
// the bridge token itself; calling the helper directly prevents startup when
// its EXECUTE permission is correctly restricted.
console.log('collector starting; bridge token is validated by each collection RPC');
await poll();
console.log('collector ready');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  if (stopping) return;
  stopping = true;
  timers.forEach(clearInterval);
  chat.stop();
  const deadline = Date.now() + 20_000;
  do {
    await Promise.all([flush(), flushDonations(), reportDonationGaps(), saveDetections()]);
    if (!flushing && !savingDonations && !reportingDonationGaps && !savingDetections
      && !outbox.length && !donationOutbox.length && !donationPending.length && !donationGaps.size) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  process.exit(outbox.length || donationOutbox.length || donationPending.length || donationGaps.size ? 1 : 0);
});
