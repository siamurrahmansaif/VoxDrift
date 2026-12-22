/**
 * Anonymous random text chat server.
 * Everything lives in RAM: no database, no chat logs. A restart wipes it all.
 */
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

/* ---------- 1. SETTINGS (edit these) ---------- */
const PORT = process.env.PORT || 3000;
// Number of reverse proxies in front of this app (Nginx, Render, etc.).
// Leave at 0 if visitors connect to Node directly. If this is wrong, IP bans
// either hit everybody (too low) or can be faked (too high).
const TRUST_PROXY = Number(process.env.TRUST_PROXY || 0);

const MAX_MESSAGE_LENGTH = 500;
const RATE_LIMIT_COUNT = 5;            // max messages...
const RATE_LIMIT_WINDOW_MS = 3000;     // ...per this many milliseconds
const BAN_MS = 24 * 60 * 60 * 1000;    // 24 hours
const REPORTS_TO_BAN = 1;              // raise to 2 or 3 to make false reports harder
const MAX_REPORTS_PER_HOUR = 3;        // per reporter IP
const MAX_CONNECTIONS_PER_IP = 10;

// Add your own words in lowercase. Only whole words match,
// so "ass" will not block "class".
const BAD_WORDS = ['fuck', 'bitch', 'asshole', 'cunt'];

/* ---------- 2. WEB SERVER ---------- */
const app = express();
app.disable('x-powered-by');

// Security headers: only load our own files, and never allow framing.
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 4096 }); // reject huge packets

/* ---------- 3. TEMPORARY MEMORY ---------- */
let waiting = [];               // sockets looking for a partner
const bans = new Map();         // ip -> time the ban ends
const reports = new Map();      // reported ip -> Map(reporter ip -> time)
const reportsMade = new Map();  // reporter ip -> [times]
const connections = new Map();  // ip -> number of open connections

/* ---------- 4. HELPERS ---------- */
function getIp(socket) {
  if (TRUST_PROXY > 0) {
    const list = String(socket.handshake.headers['x-forwarded-for'] || '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    // Count from the RIGHT: entries on the left can be faked by the visitor.
    if (list.length >= TRUST_PROXY) return list[list.length - TRUST_PROXY];
  }
  return socket.handshake.address;
}

function isBanned(ip) {
  const until = bans.get(ip);
  if (!until) return false;
  if (Date.now() < until) return true;
  bans.delete(ip); // ban has expired
  return false;
}

// Sliding window: returns false if there were already `max` actions recently.
function allow(times, max, windowMs) {
  const now = Date.now();
  while (times.length && now - times[0] >= windowMs) times.shift();
  if (times.length >= max) return false;
  times.push(now);
  return true;
}

// Catches http://, www., "site.com", emails and "site dot com".
// No filter is perfect. Add more endings to the list if you need them.
const LINK_PATTERN = /(https?:\/\/|www\.|\b[a-z0-9-]+\s*(\.|\(dot\)|\[dot\]|\sdot\s)\s*(com|net|org|io|me|gg|co|xyz|info|ly|app|link|site|online|live|tv|bd)\b)/i;

function hasBadWord(text) {
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return words.some((word) => BAD_WORDS.includes(word));
}

function removeFromQueue(socket) {
  waiting = waiting.filter((s) => s !== socket);
}

// End the current chat (if any) and tell the other person.
function endChat(socket) {
  const partner = socket.data.partner;
  if (!partner) return;
  socket.data.partner = null;
  socket.data.chatId = null;
  partner.data.partner = null;
  partner.data.chatId = null;
  partner.emit('ended', 'Stranger has disconnected.');
}

/* ---------- 5. MATCHMAKING ---------- */
// Two people can't match if either one's previous partner was the other.
function canMatch(a, b) {
  return a !== b &&
    a.data.lastPartner !== b.data.clientId &&
    b.data.lastPartner !== a.data.clientId;
}

function findPartner(socket) {
  endChat(socket);
  removeFromQueue(socket);

  const index = waiting.findIndex((other) => canMatch(socket, other));
  if (index === -1) {
    waiting.push(socket);
    socket.emit('waiting');
    return;
  }

  const [partner] = waiting.splice(index, 1);
  const chatId = crypto.randomUUID(); // stops late messages leaking into a new chat

  for (const [me, them] of [[socket, partner], [partner, socket]]) {
    me.data.partner = them;
    me.data.chatId = chatId;
    me.data.lastPartner = them.data.clientId;
    me.emit('matched', chatId);
  }
}

/* ---------- 6. SOCKET EVENTS ---------- */
// Runs before a connection is accepted.
io.use((socket, next) => {
  const ip = getIp(socket);
  if (isBanned(ip)) return next(new Error('banned'));
  if ((connections.get(ip) || 0) >= MAX_CONNECTIONS_PER_IP) return next(new Error('too-many'));
  socket.data.ip = ip;
  next();
});

function broadcastOnline() {
  io.emit('online', io.of('/').sockets.size);
}

io.on('connection', (socket) => {
  const { ip } = socket.data;
  connections.set(ip, (connections.get(ip) || 0) + 1);

  // Random ID made by the browser tab, so a reload doesn't bring back the same stranger.
  const id = socket.handshake.auth && socket.handshake.auth.clientId;
  socket.data.clientId = typeof id === 'string' && /^[a-z0-9-]{8,64}$/i.test(id) ? id : socket.id;

  const messageTimes = [];
  const findTimes = [];
  const typingTimes = [];
  broadcastOnline();

  socket.on('find', () => {
    if (allow(findTimes, 10, 10000)) findPartner(socket);
    else socket.emit('ended', 'Slow down a little, then try again.');
  });

  socket.on('stop', () => {
    removeFromQueue(socket);
    endChat(socket);
  });

  // `reply` sends the result back to the sender only.
  socket.on('message', (data, reply) => {
    if (typeof reply !== 'function') return;
    const { partner, chatId } = socket.data;
    if (!partner || !data || data.chatId !== chatId) return reply({ error: 'This chat has ended.' });
    if (typeof data.text !== 'string') return reply({ error: 'Invalid message.' });

    const text = data.text.trim();
    if (!text || text.length > MAX_MESSAGE_LENGTH) return reply({ error: 'Message is empty or too long.' });
    if (!allow(messageTimes, RATE_LIMIT_COUNT, RATE_LIMIT_WINDOW_MS)) return reply({ error: 'You are sending too fast.' });
    // NFKC turns look-alike characters (e.g. full-width letters) into normal ones.
    const plain = text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/g, '');
    if (LINK_PATTERN.test(plain)) return reply({ error: 'Links are not allowed.' });
    if (hasBadWord(plain)) return reply({ error: 'Please keep it clean.' });

    partner.emit('message', { chatId, text }); // relayed, never stored
    reply({ ok: true });
  });

  socket.on('typing', (isTyping) => {
    const { partner } = socket.data;
    // "stopped typing" always passes, so the indicator can't get stuck.
    if (partner && (!isTyping || allow(typingTimes, 10, 3000))) partner.emit('typing', Boolean(isTyping));
  });

  // Report & Block: disconnect, then ban the other person's IP.
  socket.on('report', (chatId) => {
    const { partner } = socket.data;
    if (!partner || chatId !== socket.data.chatId) return;
    const badIp = partner.data.ip;
    endChat(socket);
    socket.emit('ended', 'Stranger reported and blocked.');

    if (!reportsMade.has(ip)) reportsMade.set(ip, []);
    if (!allow(reportsMade.get(ip), MAX_REPORTS_PER_HOUR, 60 * 60 * 1000)) return;

    if (!reports.has(badIp)) reports.set(badIp, new Map());
    const reporters = reports.get(badIp);
    reporters.set(ip, Date.now()); // one vote per reporter IP
    if (reporters.size < REPORTS_TO_BAN) return;

    bans.set(badIp, Date.now() + BAN_MS);
    reports.delete(badIp);
    for (const other of io.of('/').sockets.values()) {
      if (other !== socket && other.data.ip === badIp) {
        other.emit('banned');
        other.disconnect(true);
      }
    }
  });

  socket.on('disconnect', () => {
    removeFromQueue(socket);
    endChat(socket);
    const left = connections.get(ip) - 1;
    if (left > 0) connections.set(ip, left);
    else connections.delete(ip);
    broadcastOnline();
  });
});

/* ---------- 7. CLEANUP: forget expired data every 10 minutes ---------- */
setInterval(() => {
  const now = Date.now();
  for (const ip of bans.keys()) isBanned(ip);
  for (const [ip, reporters] of reports) {
    for (const [who, time] of reporters) if (now - time > BAN_MS) reporters.delete(who);
    if (!reporters.size) reports.delete(ip);
  }
  for (const [ip, times] of reportsMade) {
    if (!times.length || now - times[times.length - 1] > 60 * 60 * 1000) reportsMade.delete(ip);
  }
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => console.log(`Chat running on http://localhost:${PORT}`));
