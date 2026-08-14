'use strict';

const { io: ioClient } = require('socket.io-client');

const READY_TIMEOUT_MS = 10_000;
const DELIVERY_TIMEOUT_MS = 15_000;

function getTarget() {
  const t = process.env.TARGET_URL;
  if (!t) throw new Error('TARGET_URL env var is required');
  return t;
}

// ── beforeScenario: sign in and capture session cookie ───────────────────────

async function signInAndCapture(context, events) {
  const TARGET_URL = getTarget();
  const { email, password } = context.vars;
  const username = email.split('@')[0];
  let res;
  try {
    res = await fetch(`${TARGET_URL}/api/auth/sign-in/username`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: TARGET_URL },
      body: JSON.stringify({ username, password }),
    });
  } catch (err) {
    events.emit('counter', 'errors.signin_exception', 1);
    throw err;
  }

  if (!res.ok) {
    events.emit('counter', 'errors.signin_failed', 1);
    throw new Error(`Sign-in failed for ${email}: HTTP ${res.status}`);
  }

  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
  const cookieHeader = setCookies.map(h => h.split(';')[0].trim()).filter(Boolean).join('; ');
  if (!cookieHeader) {
    events.emit('counter', 'errors.no_session_cookie', 1);
    throw new Error(`No session cookie in sign-in response for ${email}`);
  }

  context.vars.cookieHeader = cookieHeader;
}

// ── beforeScenario: open socket.io connection ────────────────────────────────

function openSocket(context, events, done) {
  const TARGET_URL = getTarget();
  const cookieHeader = context.vars.cookieHeader;

  const state = {
    queues: new Map(),    // eventName -> [{data, receivedAt}]
    resolvers: new Map(), // eventName -> [resolveFn]
  };
  context.vars.__events = state;

  const socket = ioClient(TARGET_URL, {
    transports: ['websocket'],
    reconnection: false,
    timeout: 10_000,
    extraHeaders: {
      Cookie: cookieHeader,
      Origin: TARGET_URL,
    },
  });
  context.vars.__socket = socket;

  socket.onAny((event, payload) => {
    const entry = { data: payload, receivedAt: Date.now() };
    const waiters = state.resolvers.get(event);
    if (waiters && waiters.length > 0) {
      const resolve = waiters.shift();
      if (waiters.length === 0) state.resolvers.delete(event);
      resolve(entry);
      return;
    }
    if (!state.queues.has(event)) state.queues.set(event, []);
    state.queues.get(event).push(entry);
  });

  socket.on('connect_error', (err) => {
    events.emit('counter', 'errors.ws_connect_failed', 1);
    done(err);
  });

  socket.on('connect', () => done(null));
}

// ── afterScenario: close socket connection ───────────────────────────────────

function closeSocket(context, events, done) {
  const socket = context.vars.__socket;
  if (socket) socket.disconnect();
  done();
}

// ── Internal: wait up to timeoutMs for a named socket.io event ──────────────

function waitForEvent(context, eventName, timeoutMs) {
  return new Promise((resolve) => {
    const state = context.vars.__events;
    if (!state) { resolve(null); return; }

    const q = state.queues.get(eventName);
    if (q && q.length > 0) {
      const entry = q.shift();
      if (q.length === 0) state.queues.delete(eventName);
      resolve(entry);
      return;
    }

    if (!state.resolvers.has(eventName)) state.resolvers.set(eventName, []);
    let settled = false;
    const resolver = (entry) => { settled = true; resolve(entry); };
    state.resolvers.get(eventName).push(resolver);

    setTimeout(() => {
      if (settled) return;
      const list = state.resolvers.get(eventName);
      if (list) {
        const idx = list.indexOf(resolver);
        if (idx !== -1) list.splice(idx, 1);
        if (list.length === 0) state.resolvers.delete(eventName);
      }
      resolve(null);
    }, timeoutMs);
  });
}

// ── beforeScenario: wait for the server's 'ready' event ─────────────────────

async function waitForReady(context, ee) {
  const entry = await waitForEvent(context, 'ready', READY_TIMEOUT_MS);
  if (!entry) {
    ee.emit('counter', 'errors.ws_ready_timeout', 1);
    throw new Error('Timed out waiting for socket.io ready event');
  }
}

// ── scenario step: POST message and await matching message:create delivery ───

async function sendMessageAndAwaitDelivery(context, ee) {
  const TARGET_URL = getTarget();
  const sentAt = Date.now();
  const content = `load-${Math.random().toString(36).slice(2, 10)}`;
  let postedId;

  let res;
  try {
    res = await fetch(`${TARGET_URL}/api/channels/${context.vars.channelId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: context.vars.cookieHeader,
        Origin: TARGET_URL,
      },
      body: JSON.stringify({ content }),
    });
  } catch (err) {
    ee.emit('counter', 'errors.send_message_exception', 1);
    return;
  }

  if (!res.ok) {
    ee.emit('counter', 'errors.send_message_failed', 1);
    return;
  }

  ee.emit('counter', 'messages.sent', 1);

  try {
    const body = await res.json();
    postedId = body?.id;
  } catch (_) { /* continue without id correlation */ }

  // Poll for the matching message:create; skip messages from other VUs in the
  // same community room until we find ours or the deadline passes.
  const deadline = sentAt + DELIVERY_TIMEOUT_MS;
  let skipped = 0;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const entry = await waitForEvent(context, 'message:create', remaining);
    if (!entry) break;
    if (!postedId || entry.data?.id === postedId) {
      const latencyMs = entry.receivedAt - sentAt;
      ee.emit('histogram', 'ws.message.delivery_ms', latencyMs);
      if (latencyMs > DELIVERY_TIMEOUT_MS) ee.emit('counter', 'errors.delivery_timeout', 1);
      return;
    }
    skipped++;
  }

  process.stderr.write(`[DELIVERY_TIMEOUT] postedId=${postedId} channelId=${context.vars.channelId} communityId=${context.vars.communityId} skipped=${skipped} elapsed=${Date.now() - sentAt}ms\n`);
  ee.emit('counter', 'errors.delivery_timeout', 1);
}

// ── scenario step: emit presence events in a loop ───────────────────────────

async function presenceBurst(context, ee) {
  const socket = context.vars.__socket;
  if (!socket) return;

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  for (let i = 0; i < 3; i++) {
    if (!socket.connected) {
      ee.emit('counter', 'errors.socket_dropped', 1);
      return;
    }
    socket.emit('presence:active');
    await sleep(5_000);
    if (!socket.connected) {
      ee.emit('counter', 'errors.socket_dropped', 1);
      return;
    }
    socket.emit('presence:idle');
    await sleep(10_000);
  }
}

module.exports = {
  signInAndCapture,
  openSocket,
  waitForReady,
  sendMessageAndAwaitDelivery,
  presenceBurst,
  closeSocket,
};
