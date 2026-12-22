/* Browser side: handles the screen and talks to server.js. */

/* ---------- 1. SETUP ---------- */
const $ = (id) => document.getElementById(id);
const messages = $('messages'), input = $('input'), sendBtn = $('sendBtn');
const nextBtn = $('nextBtn'), reportBtn = $('reportBtn'), muteBtn = $('muteBtn');

// Storage can fail in some private modes, so wrap it.
function load(store, key) { try { return window[store].getItem(key); } catch { return null; } }
function save(store, key, value) { try { window[store].setItem(key, value); } catch { /* ignore */ } }

// Random ID for this tab. (crypto.randomUUID only works on HTTPS/localhost.)
let clientId = load('sessionStorage', 'clientId');
if (!clientId) {
  clientId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => n.toString(16).padStart(2, '0')).join('');
  save('sessionStorage', 'clientId', clientId);
}

const socket = io({ auth: { clientId } });

let state = 'idle';  // 'idle' | 'waiting' | 'chatting'
let chatId = null;
let agreed = load('sessionStorage', 'agreed') === 'yes';
let muted = load('localStorage', 'muted') === 'yes';

/* ---------- 2. SCREEN HELPERS ---------- */
// textContent (never innerHTML) means a stranger can't inject code.
function addMessage(text, type) {
  const div = document.createElement('div');
  div.className = 'msg ' + type;
  div.textContent = text;
  messages.appendChild(div);
  messages.scrollTop = messages.scrollHeight;
}

// Update every button to match the current state.
function setState(next) {
  state = next;
  const chatting = state === 'chatting';
  input.disabled = sendBtn.disabled = reportBtn.disabled = !chatting;
  resetConfirm();
  if (!chatting) {
    chatId = null;
    input.value = '';
    showTyping(false);
    stopTyping();
  }
}

/* ---------- 3. DOUBLE-CLICK CONFIRMATION ---------- */
const confirmTimers = new Map();

function resetConfirm() {
  confirmTimers.forEach(clearTimeout);
  confirmTimers.clear();
  nextBtn.classList.remove('confirm');
  reportBtn.classList.remove('confirm');
  nextBtn.textContent = state === 'idle' ? 'New Chat' : 'Stop';
  reportBtn.textContent = 'Report & Block';
}

// First tap arms the button, second tap within 3 seconds runs the action.
function confirmTap(button, label, action) {
  if (confirmTimers.has(button)) return action();
  button.classList.add('confirm');
  button.textContent = label;
  confirmTimers.set(button, setTimeout(resetConfirm, 3000));
}

/* ---------- 4. SOUND (generated, no audio file needed) ---------- */
let audio;

// Browsers only allow audio after the user has tapped something.
function unlockAudio() {
  const AudioContext = window.AudioContext || window.webkitAudioContext;
  if (!audio && AudioContext) audio = new AudioContext();
  if (audio && audio.state === 'suspended') audio.resume();
}

function beep() {
  if (muted || !audio) return;
  const osc = audio.createOscillator(), gain = audio.createGain();
  osc.frequency.value = 660;
  gain.gain.setValueAtTime(0.12, audio.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.2);
  osc.connect(gain).connect(audio.destination);
  osc.start();
  osc.stop(audio.currentTime + 0.2);
}

function showMute() {
  muteBtn.textContent = muted ? '🔕 Muted' : '🔔 Sound';
  muteBtn.setAttribute('aria-pressed', String(muted));
}
muteBtn.addEventListener('click', () => {
  muted = !muted;
  save('localStorage', 'muted', muted ? 'yes' : 'no');
  unlockAudio();
  showMute();
});

/* ---------- 5. TYPING INDICATOR ---------- */
let typingTimer, hideTimer, lastTypingSent = 0;

function showTyping(on) {
  clearTimeout(hideTimer);
  $('typing').hidden = !on;
  if (on) hideTimer = setTimeout(() => showTyping(false), 3000); // safety net
}

function stopTyping() {
  clearTimeout(typingTimer);
  if (lastTypingSent) socket.emit('typing', false);
  lastTypingSent = 0;
}

input.addEventListener('input', () => {
  if (!input.value) return stopTyping();
  if (Date.now() - lastTypingSent > 1000) {  // at most one signal per second
    socket.emit('typing', true);
    lastTypingSent = Date.now();
  }
  clearTimeout(typingTimer);
  typingTimer = setTimeout(stopTyping, 1500);
});

/* ---------- 6. BUTTONS ---------- */
function startSearch() {
  if (!agreed) return $('ageModal').showModal();
  if (!socket.connected) return addMessage('Not connected yet. Try again in a moment.', 'system');
  unlockAudio();
  messages.replaceChildren();
  setState('waiting');
  socket.emit('find');
}

nextBtn.addEventListener('click', (event) => {
  if (state === 'idle') {
    if (event.detail > 1) return; // a fast double-click shouldn't skip the confirmation
    return startSearch();
  }
  const stop = () => {
    socket.emit('stop');
    setState('idle');
    addMessage('You left. Tap "New Chat" to meet someone else.', 'system');
  };
  if (state === 'waiting') stop();             // nothing to lose while searching
  else confirmTap(nextBtn, 'Really stop?', stop);
});

reportBtn.addEventListener('click', () => {
  confirmTap(reportBtn, 'Tap to confirm', () => socket.emit('report', chatId));
});

$('form').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (state !== 'chatting' || !text) return;
  const sentIn = chatId;

  // Show the bubble only after the server accepts the message.
  socket.emit('message', { chatId, text }, (result) => {
    if (sentIn !== chatId) return; // that chat is already over
    if (result.ok) return addMessage(text, 'me');
    addMessage(result.error, 'system');
    if (!input.value) input.value = text; // give the text back so it can be edited
  });
  input.value = '';
  stopTyping();
  input.focus();
});

// Keep the phone keyboard open when tapping Send.
sendBtn.addEventListener('pointerdown', (event) => event.preventDefault());

/* ---------- 7. MESSAGES FROM THE SERVER ---------- */
socket.on('online', (count) => { $('online').textContent = count; });

socket.on('waiting', () => {
  if (state === 'waiting') addMessage('Looking for a stranger...', 'system');
});

socket.on('matched', (id) => {
  // You pressed Stop just as a match arrived: decline it.
  if (state === 'idle') return socket.emit('stop');
  messages.replaceChildren();
  setState('chatting');
  chatId = id;
  addMessage('You are now chatting with a stranger. Say hi!', 'system');
});

socket.on('message', (data) => {
  if (data.chatId !== chatId) return;
  showTyping(false);
  addMessage(data.text, 'them');
  beep();
});

socket.on('typing', (on) => { if (state === 'chatting') showTyping(on); });

socket.on('ended', (reason) => {
  setState('idle');
  addMessage(reason, 'system');
});

const BANNED_TEXT = 'You have been blocked for 24 hours after a report.';
socket.on('banned', () => { setState('idle'); addMessage(BANNED_TEXT, 'system'); });

socket.on('connect_error', (error) => {
  if (error.message === 'banned') addMessage(BANNED_TEXT, 'system');
  if (error.message === 'too-many') addMessage('Too many tabs open from your network.', 'system');
});

socket.on('disconnect', (reason) => {
  if (reason === 'io client disconnect') return;
  setState('idle');
  if (reason !== 'io server disconnect') addMessage('Connection lost. Reconnecting...', 'system');
});

/* ---------- 8. POPUPS ---------- */
document.querySelectorAll('[data-open]').forEach((button) => {
  button.addEventListener('click', () => $(button.dataset.open).showModal());
});
$('ageModal').addEventListener('cancel', (event) => event.preventDefault()); // block Esc
$('agreeBtn').addEventListener('click', () => {
  agreed = true;
  save('sessionStorage', 'agreed', 'yes');
  $('ageModal').close();
  startSearch();
});
$('declineBtn').addEventListener('click', () => location.replace('about:blank'));

/* ---------- 9. MOBILE KEYBOARD ---------- */
// iOS doesn't shrink 100dvh for the keyboard, so measure the visible area.
if (window.visualViewport) {
  const fit = () => {
    if (window.visualViewport.scale > 1.01) return; // user is pinch-zooming
    document.documentElement.style.setProperty('--app-height', window.visualViewport.height + 'px');
    window.scrollTo(0, 0);
    messages.scrollTop = messages.scrollHeight;
  };
  window.visualViewport.addEventListener('resize', fit);
}

/* ---------- 10. START ---------- */
showMute();
setState('idle');
addMessage('Tap "New Chat" to begin.', 'system');
if (!agreed) $('ageModal').showModal();
