import { Agent } from 'node:https';

// A socket being OPEN only proves transport connectivity, not room membership.
export class ChatSession {
  constructor({ client, events, streamerId, onChat, onDonation, onGap,
    getCookie = () => null, onJoinTimeout = () => {}, onJoined = () => {}, log = console.log, now = Date.now, joinTimeoutMs = 30_000,
    receiveTimeoutMs = 120_000, roomIdleTimeoutMs = 180_000 }) {
    Object.assign(this, { client, events, streamerId, onChat, onDonation, onGap,
      getCookie, onJoinTimeout, onJoined, log, now, joinTimeoutMs, receiveTimeoutMs, roomIdleTimeoutMs });
    this.current = null;
    this.failures = 0;
    this.retryAt = 0;
  }

  isCurrent(session) { return this.current === session; }

  dispose(session) {
    const connection = session.connection;
    connection.stopPingInterval();
    const socket = connection.ws;
    // soop-extension.disconnect() returns early before CONNECT, leaving an
    // opening socket and its ping timer alive. Dispose both even before JOIN.
    connection.ws = null;
    connection._connected = false;
    connection._entered = false;
    if (socket) {
      socket.on('error', () => {});
      socket.terminate();
    }
  }

  stop() {
    const session = this.current;
    this.current = null;
    this.retryAt = 0;
    this.failures = 0;
    if (session) this.dispose(session);
  }

  fail(session, reason) {
    if (!this.isCurrent(session)) return;
    this.current = null; // Ignore late events from the retired socket.
    const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(this.failures++, 5));
    this.retryAt = this.now() + delayMs;
    this.log(`chat reconnect required: ${session.bno}, ${reason}; retry in ${delayMs}ms`);
    this.dispose(session);
    this.onGap(session.bno, `SOOP 채팅 수신 연결을 재설정했습니다 (${reason}). 누락 가능 구간을 확인해 주세요.`);
  }

  check() {
    const s = this.current;
    if (!s) return;
    const now = this.now();
    const state = s.connection.ws?.readyState;
    if (state === 2 || state === 3) return this.fail(s, 'socket closed');
    if (s.joinedAt === null) {
      if (now - s.startedAt >= this.joinTimeoutMs) {
        this.onJoinTimeout(s.bno, s.usedCookie);
        this.fail(s, `room join timeout${s.usedCookie ? ' (logged in)' : ' (guest)'}`);
      }
      return;
    }
    if (state !== 1) return this.fail(s, 'joined socket unavailable');
    if (now - s.lastPacketAt >= this.receiveTimeoutMs) return this.fail(s, 'no incoming packets');
    // Keepalive responses alone must not conceal a lost room subscription.
    if (now - s.lastRoomEventAt >= this.roomIdleTimeoutMs) this.fail(s, 'no room events');
  }

  // True while the joined room is still delivering packets. Used so a
  // failed live-status poll alone never tears down a working connection.
  isReceiving(withinMs = 60_000) {
    const s = this.current;
    return Boolean(s && s.joinedAt !== null && s.lastPacketAt !== null
      && this.now() - s.lastPacketAt < withinMs);
  }

  snapshot() {
    const s = this.current;
    if (!s) return { state: 'reconnecting', retryInMs: Math.max(0, this.retryAt - this.now()) };
    return { state: s.joinedAt === null ? 'joining' : 'joined', bno: s.bno,
      packets: s.packets, chats: s.chats, donations: s.donations,
      lastPacketAgeMs: s.lastPacketAt === null ? null : this.now() - s.lastPacketAt,
      lastRoomEventAgeMs: s.lastRoomEventAt === null ? null : this.now() - s.lastRoomEventAt };
  }

  async ensure(bno) {
    if (this.current && this.current.bno !== bno) this.stop();
    this.check();
    if (this.current || this.now() < this.retryAt) return;
    const connection = this.client.chat({ streamerId: this.streamerId });
    // A logged-in (adult-verified) cookie lets connect() read 19+ broadcasts
    // and sends the AuthTicket in the CONNECT/JOIN packets.
    const cookie = this.getCookie();
    if (cookie) connection.cookie = cookie;
    const s = { connection, bno, startedAt: this.now(), joinedAt: null,
      lastPacketAt: null, lastRoomEventAt: null, replayRiskUntil: Infinity,
      packets: 0, chats: 0, donations: 0, usedCookie: Boolean(cookie) };
    this.current = s;
    connection.createAgent = () => new Agent({ rejectUnauthorized: true });
    // The dependency's async message handler otherwise produces an unhandled
    // rejection on malformed packets, taking down the entire collector.
    const handleMessage = connection.handleMessage.bind(connection);
    connection.handleMessage = async (...args) => {
      if (!this.isCurrent(s)) return;
      try { await handleMessage(...args); }
      catch { this.fail(s, 'packet parsing failed'); }
    };
    const on = (event, handler) => connection.on(event, data => {
      if (this.isCurrent(s)) handler(data);
    });
    const E = this.events;
    on(E.RAW, () => { s.packets++; s.lastPacketAt = this.now(); });
    on(E.CONNECT, () => this.log(`chat transport connected: ${bno}; awaiting room join`));
    on(E.ENTER_CHAT_ROOM, event => {
      if (String(event.streamerId) !== this.streamerId
        || String(connection.liveDetail?.CHANNEL?.BNO) !== bno) {
        this.fail(s, 'room acknowledgement mismatch');
        return;
      }
      if (s.joinedAt !== null) return;
      s.joinedAt = this.now();
      s.lastPacketAt = s.lastRoomEventAt = s.joinedAt;
      s.replayRiskUntil = s.joinedAt + 30_000;
      this.log(`chat room joined: ${bno}${s.usedCookie ? ' (logged in)' : ' (guest)'}`);
      this.onJoined(bno, s.usedCookie);
    });
    const roomEvent = () => {
      if (s.joinedAt === null) return false;
      s.lastRoomEventAt = this.now();
      this.failures = 0;
      return true;
    };
    for (const event of [E.VIEWER, E.EXIT, E.SUBSCRIBE, E.NOTIFICATION]) on(event, roomEvent);
    for (const event of [E.CHAT, E.EMOTICON]) on(event, data => {
      if (!roomEvent()) return;
      s.chats++;
      this.onChat(data, bno);
    });
    for (const [event, type] of [[E.TEXT_DONATION, 'balloon'],
      [E.VIDEO_DONATION, 'video'], [E.AD_BALLOON_DONATION, 'adballoon']]) {
      on(event, data => {
        if (!roomEvent()) return;
        s.donations++;
        this.onDonation(data, type, bno, this.now() < s.replayRiskUntil);
      });
    }
    on(E.DISCONNECT, () => this.fail(s, 'SOOP disconnected'));
    try {
      await connection.connect();
      if (!this.isCurrent(s)) { this.dispose(s); return; }
      const channel = connection.liveDetail?.CHANNEL;
      if (String(channel?.BNO) !== bno || !/^[1-9]\d*$/.test(String(channel?.CHATNO))) {
        this.fail(s, 'broadcast or chat room not ready');
        return;
      }
      if (!connection.ws) throw new Error('missing socket');
      connection.ws.on('close', code => this.fail(s, `socket closed (${code})`));
      connection.ws.on('error', () => this.fail(s, 'socket error'));
    } catch (error) {
      this.fail(s, `connect failed (${error.name})`);
      // A cancelled connection can finish creating its socket after stop().
      if (!this.isCurrent(s)) this.dispose(s);
    }
  }
}
