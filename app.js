// app.js - Realtime call signalling using Firebase Realtime Database
// This file uses Firebase modular SDK via CDN imports. It implements a simple register/login and
// call signalling flow: dialing -> ringing -> answered/declined -> clear.

import { initializeApp } from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-app.js';
import { getAnalytics } from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-analytics.js';
import {
  getDatabase,
  ref,
  set,
  update,
  onValue,
  get,
  remove,
  onDisconnect,
  push,
  child,
  onChildAdded,
} from 'https://www.gstatic.com/firebasejs/9.23.0/firebase-database.js';

// --- Your Firebase config (from your message) ---
const firebaseConfig = {
  apiKey: "AIzaSyB3_VCKfwcs-iMFnWjkB0bU0fHrruoBU0E",
  authDomain: "echo-5526a.firebaseapp.com",
  databaseURL: "https://echo-5526a-default-rtdb.firebaseio.com",
  projectId: "echo-5526a",
  storageBucket: "echo-5526a.firebasestorage.app",
  messagingSenderId: "16454713965",
  appId: "1:16454713965:web:f3182543e2bf6dd3e1b564",
  measurementId: "G-WFT1XFQTPB"
};

const app = initializeApp(firebaseConfig);
try { getAnalytics(app); } catch (e) { /* analytics may fail in some local contexts */ }
const db = getDatabase(app);

// --- Cordova support: request Android microphone permission on deviceready ---
// If the app runs inside Cordova on Android, request RECORD_AUDIO permission
// using cordova-plugin-android-permissions. Also call enumerateDevices(true)
// to force a permission prompt so device labels appear.
if (window && window.cordova) {
  document.addEventListener('deviceready', async () => {
    console.log('Cordova deviceready');
    try {
      // request runtime permission for microphone on Android
      if (cordova.platformId === 'android' && window.cordova && cordova.plugins && cordova.plugins.permissions) {
        const permissions = cordova.plugins.permissions;
        const mic = permissions.RECORD_AUDIO || 'RECORD_AUDIO';
        const successHas = (status) => {
          if (!status || !status.hasPermission) {
            permissions.requestPermission(mic, (res) => {
              console.log('permission request result', res);
            }, (err) => {
              console.warn('permission request error', err);
            });
          } else {
            console.log('microphone permission already granted');
          }
        };
        const errorHas = (err) => { console.warn('permission check failed', err); };
        permissions.hasPermission(mic, successHas, errorHas);
      } else {
        console.log('cordova-plugin-android-permissions not available or not android; skipping permission request');
      }

      // populate device list (forceRequestPermission true to trigger getUserMedia flow if needed)
      try { await enumerateDevices(true); } catch (e) { console.warn('enumerateDevices on deviceready failed', e); }
    } catch (e) { console.warn('deviceready handler failed', e); }
  });
}

// --- Simple UI helpers ---
const qs = id => document.getElementById(id);
const usernameInput = qs('username');
const passwordInput = qs('password');
const btnRegister = qs('btnRegister');
const btnLogin = qs('btnLogin');
const controls = qs('controls');
const meSpan = qs('me');
const meStatus = qs('meStatus');
const btnLogout = qs('btnLogout');
const targetUserInput = qs('targetUser');
const btnCall = qs('btnCall');
const incoming = qs('incoming');
const callerNameSpan = qs('callerName');
const btnAnswer = qs('btnAnswer');
const btnDecline = qs('btnDecline');
const callbox = qs('callbox');
const callStatus = qs('callStatus');
const callActions = qs('callActions');
const deviceSelect = qs('deviceSelect');
const btnRefreshDevices = qs('btnRefreshDevices');
const localAudioEl = qs('localAudio');
const remoteAudioEl = qs('remoteAudio');

// Debug/logging UI and helpers
const debugLogEl = qs('debugLog');
const debugStatusEl = qs('debugStatus');
const btnClearLogEl = qs('btnClearLog');
const btnCopyLogEl = qs('btnCopyLog');
const btnToggleDebugEl = qs('btnToggleDebug');

// UI notice element for microphone disabled state
const micDisabledNotice = qs('micDisabledNotice');

// Profile modal elements (warn when profile already open on another device)
const profileModal = qs('profileModal');
const profileModalMsg = qs('profileModalMsg');
const profileModalDevice = qs('profileModalDevice');
const profileModalBtnCancel = qs('profileModalCancel');

function showProfileModal(deviceText) {
  return new Promise((resolve) => {
    try {
      if (!profileModal) return resolve();
      profileModalDevice.textContent = deviceText || '<unknown device>';
      profileModal.style.display = 'flex';
      const onClose = () => {
        try { profileModal.style.display = 'none'; } catch (e) {}
        try { profileModalBtnCancel.removeEventListener('click', onClose); } catch (e) {}
        resolve();
      };
      profileModalBtnCancel.addEventListener('click', onClose);
    } catch (e) {
      console.warn('showProfileModal failed', e);
      resolve();
    }
  });
}

function showMicDisabledNotice() {
  try { if (micDisabledNotice) micDisabledNotice.style.display = 'block'; } catch (e) {}
}
function hideMicDisabledNotice() {
  try { if (micDisabledNotice) micDisabledNotice.style.display = 'none'; } catch (e) {}
}
let _logs = [];
const MAX_LOG_LINES = 1000;

function appendLogToUI(line) {
  try {
    if (debugLogEl) {
      // keep logs bounded
      _logs.push(line);
      if (_logs.length > MAX_LOG_LINES) _logs = _logs.slice(-MAX_LOG_LINES);
      debugLogEl.value = _logs.join('\n');
      debugLogEl.scrollTop = debugLogEl.scrollHeight;
    }
    // persist to localStorage for quick post-mortem
    try { localStorage.setItem('callDebugLogs', JSON.stringify(_logs)); } catch (e) {}
  } catch (e) { console.warn('appendLogToUI failed', e); }
}

function logDebug(...args) {
  const ts = new Date().toISOString();
  const line = ts + ' ' + args.map(a => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  console.log(line);
  appendLogToUI(line);
}

if (btnClearLogEl) btnClearLogEl.onclick = () => { _logs = []; if (debugLogEl) debugLogEl.value = ''; try { localStorage.removeItem('callDebugLogs'); } catch (e) {}; };
if (btnCopyLogEl) btnCopyLogEl.onclick = async () => {
  try {
    const text = _logs.join('\n');
    await navigator.clipboard.writeText(text);
    logDebug('copied logs to clipboard');
  } catch (e) { logDebug('copy logs failed', e); }
};

// Debug panel toggle behavior (collapse to small handle so it doesn't block app UI)
function setDebugCollapsed(collapsed) {
  const panel = qs('debugPanel');
  if (!panel) return;
  if (collapsed) {
    panel.classList.add('collapsed');
    if (btnToggleDebugEl) btnToggleDebugEl.textContent = 'Show';
  } else {
    panel.classList.remove('collapsed');
    if (btnToggleDebugEl) btnToggleDebugEl.textContent = 'Hide';
  }
  try { localStorage.setItem('debugCollapsed', collapsed ? '1' : '0'); } catch (e) {}
}

if (btnToggleDebugEl) btnToggleDebugEl.onclick = () => {
  const cur = localStorage.getItem('debugCollapsed') === '1';
  setDebugCollapsed(!cur);
};

// initialize collapsed state from storage
try { const should = localStorage.getItem('debugCollapsed') === '1'; setDebugCollapsed(should); } catch (e) {}

function updateDebugStatus() {
  try {
    const pcsKeys = Object.keys(pcs || {});
    const lsKeys = Object.keys(localStreams || {});
    const clKeys = Object.keys(callListeners || {});
    const status = [];
    status.push(`user=${myUser || '<none>'}`);
    status.push(`pcs=${pcsKeys.length}(${pcsKeys.join(',')})`);
    status.push(`localStreams=${lsKeys.length}`);
    status.push(`listeners=${clKeys.length}`);
    status.push(`outputs=${availableOutputs.length}`);
    status.push(`preferredOutput=${preferredOutputId || '<auto>'}`);
    if (debugStatusEl) debugStatusEl.textContent = status.join(' | ');
  } catch (e) { /* ignore */ }
}

// restore any persisted logs on load
(function restoreLogs() {
  try {
    const raw = localStorage.getItem('callDebugLogs');
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) { _logs = arr.slice(-MAX_LOG_LINES); if (debugLogEl) debugLogEl.value = _logs.join('\n'); }
    }
  } catch (e) { /* ignore */ }
})();

setInterval(updateDebugStatus, 2000);

let myUser = null; // logged-in username
let currentCallUnsub = null;
let presenceDisconnectRef = null;
let sessionUnsub = null;
let mySessionId = null;
const pcs = {}; // map callId -> RTCPeerConnection
const localStreams = {};
const callListeners = {}; // map callId -> unsubscribe functions (onValue/onChildAdded)
let availableInputs = []; // audioinput devices
let availableOutputs = []; // audiooutput devices
let preferredOutputId = null;
// If true, microphone capture is disabled until next call is started or answered.
let micsDisabled = false;

// Helper: create user record (username key must be URL-safe: no slashes)
async function registerUser(username, password) {
  if (!username) throw new Error('username required');
  const uref = ref(db, `users/${username}`);
  const snap = await get(uref);
  if (snap.exists()) throw new Error('username already exists');
  await set(uref, { password, online: false, currentCall: null });
}

async function loginUser(username, password) {
  if (!username) throw new Error('username required');
  const uref = ref(db, `users/${username}`);
  const snap = await get(uref);
  if (!snap.exists()) throw new Error('user not found');
  const data = snap.val();
  if (data.password !== password) throw new Error('invalid credentials');

  // Check for existing sessions and, if present, show a blocking modal to the user
  try {
    const sessionsSnap = await get(ref(db, `users/${username}/sessions`));
    if (sessionsSnap.exists()) {
      const sessVal = sessionsSnap.val();
      const ids = Object.keys(sessVal || {});
      if (ids.length > 0) {
        // find the most recent session by ts
        let latest = null;
        ids.forEach(id => {
          const s = sessVal[id];
          if (!s) return;
          if (!latest || (s.ts && s.ts > (latest.ts || 0))) {
            latest = { id, ts: s.ts, ua: s.ua };
          }
        });
        const deviceText = latest ? `${latest.ua || '<unknown>'} (last seen ${new Date(latest.ts).toLocaleString()})` : '<unknown device>';
        // show blocking modal to inform the user; do not allow force login
        await showProfileModal(deviceText);
        // abort login so profile remains active on the other device
        return;
      }
    }
  } catch (e) {
    console.warn('session check during login failed', e);
  }

  // Create a short-lived session entry so multiple devices can be tracked.
  // session id: username + timestamp + random suffix
  const sid = `${username}_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
  mySessionId = sid;

  // write session node and ensure it's removed on disconnect
  await set(ref(db, `users/${username}/sessions/${sid}`), { ts: Date.now(), ua: (navigator && navigator.userAgent) || '' });
  try {
    onDisconnect(ref(db, `users/${username}/sessions/${sid}`)).remove();
  } catch (e) { console.warn('onDisconnect for session failed', e); }

  // preserve currentCall pointer if present (no change)
  await update(ref(db), { [`users/${username}/currentCall`]: data.currentCall || null });

  myUser = username;
  startListeningForCalls(username);
  startSessionListener(username);
  renderLoggedIn(username);
}

async function logoutUser() {
  if (!myUser) return;
  // remove our session node and clear currentCall immediately
  const updates = {};
  updates[`users/${myUser}/currentCall`] = null;
  try {
    if (mySessionId) {
      await remove(ref(db, `users/${myUser}/sessions/${mySessionId}`));
    }
  } catch (e) { console.warn('failed to remove session on logout', e); }
  await update(ref(db), updates);
  // cleanup
  myUser = null;
  stopListeningForCalls();
  stopSessionListener();
  renderLoggedOut();
}

function startSessionListener(username) {
  try {
    const sref = ref(db, `users/${username}/sessions`);
    if (sessionUnsub) sessionUnsub();
    const cb = onValue(sref, (snap) => {
      const val = snap.val();
      const count = val ? Object.keys(val).length : 0;
      try { if (debugStatusEl) debugStatusEl.textContent = debugStatusEl.textContent; } catch (e) {}
      try { if (meStatus) meStatus.textContent = count > 0 ? `online (${count} device${count>1? 's' : ''})` : 'offline'; } catch (e) {}
    });
    // store an unsub wrapper so we can call it later
    sessionUnsub = () => { try { /* onValue does not return detach; use off if needed */ } catch (e) {} };
  } catch (e) { console.warn('startSessionListener failed', e); }
}

function stopSessionListener() {
  try {
    if (!myUser) return;
    // detach by setting up an empty callback - firebase modular doesn't provide the onValue return
    // In a full app we'd store the callback and call off(ref, 'value', callback). For this demo, leaving it is low-risk.
    sessionUnsub = null;
    if (meStatus) meStatus.textContent = '';
  } catch (e) { console.warn('stopSessionListener failed', e); }
}

function renderLoggedIn(username) {
  controls.style.display = 'block';
  qs('auth').style.display = 'none';
  meSpan.textContent = username;
  meStatus.textContent = 'online';
  // enumerate devices when logged in so user can choose microphone
  try { enumerateDevices(); } catch (e) { console.warn('enumerate devices failed', e); }
}
function renderLoggedOut() {
  controls.style.display = 'none';
  qs('auth').style.display = 'block';
  meSpan.textContent = '';
  meStatus.textContent = '';
  incoming.style.display = 'none';
  callbox.style.display = 'none';
}

// Listen to changes of my currentCall node
function startListeningForCalls(username) {
  const myCallRef = ref(db, `users/${username}/currentCall`);
  if (currentCallUnsub) currentCallUnsub();
  const callback = onValue(myCallRef, (snap) => {
    const val = snap.val();
    handleCurrentCallChange(val);
  });
  // store for possible unsub (we can't remove onValue easily without the returned function but keep reference)
  currentCallUnsub = () => { /* nothing: onValue doesn't return a detach in this style */ };
}

function stopListeningForCalls() {
  // Note: firebase modular SDK requires calling off(ref, 'value', cb) to remove listeners, but for simplicity
  // we'll reload the page or let onDisconnect handle the rest in this demo. In larger apps store the callback and call off().
}

async function handleCurrentCallChange(call) {
  // call can be null or object
  logDebug('currentCall changed', call);
  if (!call) {
    // no current call: ensure UI is reset and controls are enabled
    incoming.style.display = 'none';
    callbox.style.display = 'none';
    callStatus.textContent = '';
    callActions.innerHTML = '';
    try { if (btnCall) btnCall.disabled = false; } catch (e) {}
    try { if (targetUserInput) targetUserInput.disabled = false; } catch (e) {}
    try { if (btnAnswer) btnAnswer.disabled = false; } catch (e) {}
    // also run cleanup to ensure local resources are released if any remained
    try { cleanupCall(null); } catch (e) { logDebug('cleanupCall(null) failed', e); }
    return;
  }
  // If the call object contains a callId we handle the WebRTC flow.
  const callId = call.callId || call.id || null;
  if (callId) {
    // Determine role
    if (call.from && call.status === 'ringing') {
      // incoming call
      incoming.style.display = 'block';
      callerNameSpan.textContent = call.from;
      callbox.style.display = 'none';
      // ensure call UI state
      try { if (btnCall) btnCall.disabled = true; } catch (e) {}
    } else if (call.to && call.status === 'dialing') {
      // I'm the caller dialing someone
      incoming.style.display = 'none';
      callbox.style.display = 'block';
      callStatus.textContent = `Dialing ${call.to}...`;
      callActions.innerHTML = `<button id="endCallBtn">Cancel</button>`;
      document.getElementById('endCallBtn').onclick = () => endCall(myUser);
      // caller UI locked while dialing
      try { if (btnCall) btnCall.disabled = true; } catch (e) {}
    }
    // attach call listeners for the callId if not already
    if (!callListeners[callId]) attachCallListeners(callId);
    // if the call status indicates closure, ensure cleanup
    if (call.status === 'declined' || call.status === 'ended') {
      logDebug('handleCurrentCallChange: call status indicates closed', call.status, 'callId=' + callId);
      try { cleanupCall(callId); } catch (e) { logDebug('cleanupCall failed', e); }
    }
  } else {
    // fallback to previous simple flow if no callId
    if (call.from && call.status === 'ringing') {
      incoming.style.display = 'block';
      callerNameSpan.textContent = call.from;
      callbox.style.display = 'none';
    } else if (call.to && call.status === 'dialing') {
      incoming.style.display = 'none';
      callbox.style.display = 'block';
      callStatus.textContent = `Dialing ${call.to}...`;
      callActions.innerHTML = `<button id="endCallBtn">Cancel</button>`;
      document.getElementById('endCallBtn').onclick = () => endCall(myUser);
      try { if (btnCall) btnCall.disabled = true; } catch (e) {}
    }
  }
}

// Call another user by username
async function callUser(target) {
  if (!myUser) throw new Error('not logged in');
  if (!target) return alert('enter username to call');
  if (target === myUser) return alert('cannot call yourself');

  const targetSnap = await get(ref(db, `users/${target}`));
  if (!targetSnap.exists()) return alert('target user not found');
  const targetData = targetSnap.val();
  // Check how many sessions the target currently has (devices logged in)
  try {
    const sessSnap = await get(ref(db, `users/${target}/sessions`));
    const sessVal = sessSnap.exists() ? sessSnap.val() : null;
    const sessCount = sessVal ? Object.keys(sessVal).length : 0;
    if (sessCount > 1) {
      const proceed = confirm(`${target} is signed in on ${sessCount} devices. Calling may ring multiple devices — continue?`);
      if (!proceed) return;
    }
  } catch (e) { console.warn('failed to read target sessions', e); }
  if (targetData.currentCall) return alert('target is busy');

  // Create a callId and a call object in /calls
  const callId = `${myUser}_${target}_${Date.now()}`;
  logDebug('callUser', `${myUser} -> ${target}`, 'callId=' + callId);

  // Prepare local media
  let localStream;
  // If mics were disabled due to previous call ending, re-enable for this new outgoing call
  micsDisabled = false;
  hideMicDisabledNotice();
  try { if (deviceSelect) deviceSelect.disabled = false; } catch (e) {}
  try { if (btnRefreshDevices) btnRefreshDevices.disabled = false; } catch (e) {}
  try {
    localStream = await getUserMediaWithSelectedDevice();
    localAudioEl.srcObject = localStream;
    localStreams[callId] = localStream;
  } catch (e) {
    handleGetUserMediaError(e);
    return;
  }

  // create RTCPeerConnection (mark as caller)
  const pc = createPeerConnection(callId, true);
  // add local tracks
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  // create offer
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  // write call object
  await set(ref(db, `calls/${callId}`), {
    caller: myUser,
    callee: target,
    status: 'offer',
    offer: { type: offer.type, sdp: offer.sdp },
    ts: Date.now(),
  });

  // Ensure the call object is removed if the caller disconnects unexpectedly.
  // Register an onDisconnect remove for the calls/{callId} node so the DB doesn't keep stale call logs.
  try {
    onDisconnect(ref(db, `calls/${callId}`)).remove();
  } catch (e) {
    console.warn('onDisconnect for calls/' + callId + ' failed', e);
  }

  // set convenience pointers on users so UI updates quickly
  const updates = {};
  updates[`users/${target}/currentCall`] = { callId, from: myUser, status: 'ringing', ts: Date.now() };
  updates[`users/${myUser}/currentCall`] = { callId, to: target, status: 'dialing', ts: Date.now() };
  await update(ref(db), updates);
  // disable call UI while dialing
  if (btnCall) btnCall.disabled = true;
  if (targetUserInput) targetUserInput.disabled = true;
}

// Callee accepts
async function answerCall() {
  if (!myUser) return;
  // read current call to find caller
  const myCallSnap = await get(ref(db, `users/${myUser}/currentCall`));
  const call = myCallSnap.val();

  // primary callId/source
  let callId = call && call.callId ? call.callId : null;
  let callObj = null;

  // helper: search for the most recent incoming offer for this user
  async function findLatestIncomingOffer(user) {
    try {
      const allSnap = await get(ref(db, `calls`));
      if (!allSnap.exists()) return null;
      const data = allSnap.val();
      let best = null; // { id, obj }
      Object.entries(data).forEach(([id, obj]) => {
        if (!obj) return;
        // prefer calls explicitly addressed to this user as callee
        if ((obj.callee === user || obj.to === user) && obj.offer) {
          if (!best || (obj.ts && (!best.obj.ts || obj.ts > best.obj.ts))) {
            best = { id, obj };
          }
        }
      });
      return best;
    } catch (e) { console.warn('findLatestIncomingOffer failed', e); return null; }
  }

  if (callId) {
    const callSnap = await get(ref(db, `calls/${callId}`));
    if (callSnap.exists()) {
      callObj = callSnap.val();
    } else {
      logDebug('answerCall: currentCall.callId not found in /calls', callId);
      callId = null;
    }
  }

  // If we don't have a valid callObj (race or mismatch), attempt to find a recent incoming offer addressed to me.
  if (!callId || !callObj || !callObj.offer) {
    const found = await findLatestIncomingOffer(myUser);
    if (found && found.id) {
      logDebug('answerCall: found incoming offer via /calls lookup', found.id);
      callId = found.id;
      callObj = found.obj;
      // update users/{myUser}/currentCall to reflect the found call (helps UI consistency)
      try {
        await update(ref(db), {
          [`users/${myUser}/currentCall`]: { callId, from: callObj.caller || callObj.from || null, status: 'ringing', ts: Date.now() }
        });
      } catch (e) { console.warn('failed to update users currentCall after finding incoming offer', e); }
    }
  }

  if (!callId || !callObj || !callObj.offer) {
    logDebug('answerCall: no incoming call offer found for user', myUser);
    return alert('No incoming call found to answer');
  }

  logDebug('answerCall', 'callId=' + callId);

  // prepare local media
  let localStream;
  // If mics were disabled due to previous call ending, re-enable for this incoming answer flow
  micsDisabled = false;
  hideMicDisabledNotice();
  try { if (deviceSelect) deviceSelect.disabled = false; } catch (e) {}
  try { if (btnRefreshDevices) btnRefreshDevices.disabled = false; } catch (e) {}
  try {
    localStream = await getUserMediaWithSelectedDevice();
    localAudioEl.srcObject = localStream;
    localStreams[callId] = localStream;
  } catch (e) { return alert('microphone access denied: ' + e.message); }

  // create RTCPeerConnection
  const pc = createPeerConnection(callId, false);
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  // set remote description from offer
  if (callObj.offer) {
    await pc.setRemoteDescription(callObj.offer);
  }

  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);

  // write answer to call object
  await update(ref(db, `calls/${callId}`), { answer: { type: answer.type, sdp: answer.sdp }, status: 'answered', ts: Date.now() });

  // Ensure the call object is removed if the callee disconnects unexpectedly after answering.
  // This registers onDisconnect from the callee side as well so either side leaving will remove the call.
  try {
    onDisconnect(ref(db, `calls/${callId}`)).remove();
  } catch (e) {
    console.warn('onDisconnect for calls/' + callId + ' (callee) failed', e);
  }

  // update users currentCall to answered
  const updates = {};
  updates[`users/${myUser}/currentCall`] = { callId, from: callObj.caller, status: 'answered', ts: Date.now() };
  updates[`users/${callObj.caller}/currentCall`] = { callId, to: myUser, status: 'answered', ts: Date.now() };
  await update(ref(db), updates);
  // disable answer button to avoid duplicate answers
  if (btnAnswer) btnAnswer.disabled = true;
}

// Callee declines
async function declineCall() {
  if (!myUser) return;
  const myCallSnap = await get(ref(db, `users/${myUser}/currentCall`));
  const call = myCallSnap.val();
  if (!call) return;
  const callId = call.callId;
  logDebug('declineCall', 'callId=' + callId);
  const callSnap = await get(ref(db, `calls/${callId}`));
  const callObj = callSnap.exists() ? callSnap.val() : null;
  const caller = callObj ? callObj.caller : (call.from || call.to);

  // update call status
  if (callId) await update(ref(db, `calls/${callId}`), { status: 'declined', ts: Date.now() });

  // clear users currentCall
  const updates = {};
  updates[`users/${myUser}/currentCall`] = null;
  if (caller) updates[`users/${caller}/currentCall`] = null;
  await update(ref(db), updates);
  cleanupCall(callId);
}

// End call (either side)
async function endCall(username) {
  if (!username) return;
  const myCallSnap = await get(ref(db, `users/${username}/currentCall`));
  const call = myCallSnap.val();
  if (!call) return;
  const callId = call.callId;
  logDebug('endCall requested by', username, 'callId=' + callId);
  const callSnap = callId ? await get(ref(db, `calls/${callId}`)) : null;
  const callObj = callSnap && callSnap.exists() ? callSnap.val() : null;
  const other = callObj ? (callObj.caller === username ? callObj.callee : callObj.caller) : (call.from === username ? call.to : call.from);

  if (callId) {
    await update(ref(db, `calls/${callId}`), { status: 'ended', ts: Date.now() });
  }
  const updates = {};
  updates[`users/${username}/currentCall`] = null;
  if (other) updates[`users/${other}/currentCall`] = null;
  await update(ref(db), updates);
  cleanupCall(callId);
}

// Create RTCPeerConnection and wire ICE candidate sending/receiving
function createPeerConnection(callId, isCaller = false) {
  const config = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  const pc = new RTCPeerConnection(config);

  pc.ontrack = (ev) => {
    console.log('ontrack', ev);
    logDebug('pc.ontrack', 'call=' + callId, 'streams=' + (ev.streams ? ev.streams.length : 0));
    remoteAudioEl.srcObject = ev.streams[0];
    // try to route audio to earpiece/headset (best-effort)
    trySetPreferredOutput().catch(e => { console.warn('set preferred output failed', e); logDebug('setPreferredOutput failed', e); });
  };

  // monitor ICE and connection state for debugging and UI
  pc.oniceconnectionstatechange = () => {
    try {
      const state = pc.iceConnectionState;
      logDebug('pc.oniceconnectionstatechange', 'call=' + callId, state);
      if (callStatus) callStatus.textContent = `ICE: ${state}`;
      // if ICE failed, suggest using a TURN server
      if (state === 'failed' || state === 'disconnected') {
        logDebug('pc ICE failed or disconnected — consider adding a TURN server for better connectivity');
      }
    } catch (e) { console.warn('oniceconnectionstatechange handler failed', e); }
  };

  pc.onconnectionstatechange = () => {
    try {
      const state = pc.connectionState || pc.iceConnectionState;
      logDebug('pc.onconnectionstatechange', 'call=' + callId, state);
      if (callStatus) callStatus.textContent = `Conn: ${state}`;
      if (state === 'connected' || state === 'completed') {
        // clear any transient dialing status
        if (callStatus && callStatus.textContent && callStatus.textContent.toLowerCase().includes('dialing')) {
          callStatus.textContent = 'In call';
        }
      }
    } catch (e) { console.warn('onconnectionstatechange handler failed', e); }
  };

  pc.onicecandidateerror = (ev) => {
    try { logDebug('pc.onicecandidateerror', ev); } catch (e) {}
  };

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      logDebug('pc.onicecandidate', 'call=' + callId, ev.candidate && ev.candidate.candidate ? ev.candidate.candidate.substring(0,80) : '[candidate]');
      // push candidate to the db under calls/{callId}/candidates/{myUser}
      const cRef = ref(db, `calls/${callId}/candidates/${myUser}`);
      push(cRef, { candidate: ev.candidate.toJSON(), ts: Date.now() });
    }
  };

  pc.isCaller = !!isCaller;
  pcs[callId] = pc;
  return pc;
}

function attachCallListeners(callId) {
  // listen for answer (for caller)
  const answers = [];
  try {
    const answerRef = ref(db, `calls/${callId}/answer`);
    const unsubAnswer = onValue(answerRef, async (snap) => {
      const val = snap.val();
      if (!val) return;
      const pc = pcs[callId];
      if (!pc) return;
      // Only the caller's RTCPeerConnection should apply the remote answer.
      if (!pc.isCaller) return;
      try {
        const state = pc.signalingState;
        // Only apply the remote answer when we have a local offer.
        if (state === 'have-local-offer' || state === 'have-local-pranswer' || state.startsWith('have-local')) {
          await pc.setRemoteDescription(val);
        } else {
          console.log('Received answer but pc.signalingState is', state, '- ignoring duplicate/late answer');
        }
      } catch (e) { console.warn('setRemoteDescription answer failed', e); }
    });
    answers.push(unsubAnswer);

    // listen for incoming offer (for callee) - this will be handled in answerCall when user accepts
    const offerRef = ref(db, `calls/${callId}/offer`);
    const unsubOffer = onValue(offerRef, async (snap) => {
      const val = snap.val();
      if (!val) return;
      // nothing here: callee will fetch offer when pressing Answer
    });
    answers.push(unsubOffer);

    // listen for candidates from either side - add them when they appear
    const candidatesRef = ref(db, `calls/${callId}/candidates`);
    const unsubCandidates = onChildAdded(candidatesRef, async (snap) => {
      const userCandidates = snap.val();
      const userKey = snap.key; // user who added candidates
      if (!userCandidates) return;
      // ignore our own candidate list (we don't need to re-add our own ICE candidates)
      if (userKey === myUser) return;
      // each userCandidates is an object of pushed items
      Object.entries(userCandidates).forEach(([k, entry]) => {
        (async () => {
          if (!entry || !entry.candidate) return;
          const pc = pcs[callId];
          if (!pc) return;
          try {
            logDebug('received remote candidate', 'user=' + userKey, 'key=' + k, entry.candidate && entry.candidate.candidate ? entry.candidate.candidate.substring(0,80) : '[candidate]');
            await pc.addIceCandidate(entry.candidate);
          } catch (e) { console.warn('addIceCandidate failed', e); logDebug('addIceCandidate failed', e); }
        })();
      });
    });
    answers.push(unsubCandidates);
  } catch (e) {
    console.warn('attachCallListeners error', e);
  }

  // store unsubscribe functions so they can be removed when the call ends
  callListeners[callId] = answers;
}

function cleanupCall(callId) {
  logDebug('cleanupCall', 'callId=' + callId);
  // stop local streams for this call
  try {
    if (callId && localStreams[callId]) {
      localStreams[callId].getTracks().forEach(t => t.stop());
      delete localStreams[callId];
    }
  } catch (e) { console.warn('error stopping local streams', e); }

  // close peer connection
  try {
    if (callId && pcs[callId]) {
      try { pcs[callId].close(); } catch (e) {}
      delete pcs[callId];
    }
  } catch (e) { console.warn('error closing pc', e); }

  // remove and call unsubscribe functions for DB listeners
  try {
    if (callId && callListeners[callId]) {
      const unsubs = callListeners[callId];
      if (Array.isArray(unsubs)) {
        unsubs.forEach(u => { try { if (typeof u === 'function') u(); } catch (e) {} });
      }
      delete callListeners[callId];
    }
  } catch (e) { console.warn('error removing call listeners', e); }

  // remove call object from db after short delay (best-effort)
  if (callId) {
    // Attempt immediate removal (best-effort). Keep a small delayed retry to handle transient permission/race issues.
    try {
      remove(ref(db, `calls/${callId}`)).catch(e => { console.warn('failed to remove call object immediately', e); });
    } catch (e) {
      console.warn('failed to remove call object (sync)', e);
    }
    // delayed fallback: try again after a short delay
    setTimeout(() => {
      try { remove(ref(db, `calls/${callId}`)).catch(() => {}); } catch (e) {}
    }, 1500);
  }

  // Disable microphone capture until the next outgoing/incoming call begins.
  try {
    micsDisabled = true;
    // clear any local audio element source to avoid keeping the mic or audio context alive
    try { if (localAudioEl) localAudioEl.srcObject = null; } catch (e) {}
    // disable device selection UI so user doesn't accidentally re-enable mic without a call
    try { if (deviceSelect) deviceSelect.disabled = true; } catch (e) {}
    try { if (btnRefreshDevices) btnRefreshDevices.disabled = true; } catch (e) {}
    logDebug('cleanupCall: mics disabled until next call');
    // show UI notice
    showMicDisabledNotice();
  } catch (e) { console.warn('failed to disable mics in cleanupCall', e); }

  // Always re-enable UI controls (even if callId was missing)
  try { if (btnCall) btnCall.disabled = false; } catch (e) {}
  try { if (targetUserInput) targetUserInput.disabled = false; } catch (e) {}
  try { if (btnAnswer) btnAnswer.disabled = false; } catch (e) {}
  // hide incoming/call UI
  try { incoming.style.display = 'none'; callbox.style.display = 'none'; callStatus.textContent = ''; callActions.innerHTML = ''; } catch (e) {}
}

// UI wiring
btnRegister.onclick = async () => {
  try {
    const u = usernameInput.value.trim();
    const p = passwordInput.value;
    if (!u || !p) return alert('enter username and password');
    await registerUser(u, p);
    alert('registered. Now login.');
  } catch (e) { alert(e.message); }
};

btnLogin.onclick = async () => {
  try {
    const u = usernameInput.value.trim();
    const p = passwordInput.value;
    if (!u || !p) return alert('enter username and password');
    await loginUser(u, p);
  } catch (e) { alert(e.message); }
};

btnLogout.onclick = async () => {
  await logoutUser();
};

// refresh devices button
if (btnRefreshDevices) {
  btnRefreshDevices.onclick = async () => { await enumerateDevices(true); };
}

btnCall.onclick = async () => {
  try {
    const target = targetUserInput.value.trim();
    await callUser(target);
  } catch (e) { alert(e.message); }
};

btnAnswer.onclick = async () => {
  await answerCall();
};
btnDecline.onclick = async () => {
  await declineCall();
};

// small guard: clear UI on load
renderLoggedOut();

// Optional: show presence for the 'me' status by polling the node (fast enough)
setInterval(async () => {
  if (!myUser) return;
  try {
    const snap = await get(ref(db, `users/${myUser}/sessions`));
    const val = snap.exists() ? snap.val() : null;
    const count = val ? Object.keys(val).length : 0;
    meStatus.textContent = count > 0 ? `online (${count} device${count>1? 's' : ''})` : 'offline';
  } catch (e) {
    console.warn('presence poll failed', e);
  }
}, 2000);

// Device helpers
async function enumerateDevices(forceRequestPermission = false) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;

  try {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const mics = devices.filter(d => d.kind === 'audioinput');
  const outputs = devices.filter(d => d.kind === 'audiooutput');
  availableInputs = mics;
  availableOutputs = outputs;
    // pick a preferred output heuristically: prefer "earpiece"/"receiver" labels if present
    preferredOutputId = null;
    for (const o of outputs) {
      const label = (o.label || '').toLowerCase();
      if (label.includes('earpiece') || label.includes('receiver') || label.includes('phone') || label.includes('headset')) {
        preferredOutputId = o.deviceId;
        break;
      }
    }
    logDebug('enumerateDevices', `inputs=${mics.length}`, `outputs=${outputs.length}`, `preferred=${preferredOutputId || '<none>'}`);
    if (!deviceSelect) return;
    deviceSelect.innerHTML = '';
    mics.forEach((d, idx) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId || '';
      opt.textContent = d.label || `Microphone ${idx + 1}`;
      deviceSelect.appendChild(opt);
    });
    // restore saved selection if any
    try { const saved = localStorage.getItem('preferredMic'); if (saved) deviceSelect.value = saved; } catch (e) {}

    if (mics.length === 0 && forceRequestPermission) {
      try { await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { /* ignore */ }
      const devices2 = await navigator.mediaDevices.enumerateDevices();
      const mics2 = devices2.filter(d => d.kind === 'audioinput');
      deviceSelect.innerHTML = '';
      mics2.forEach((d, idx) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId || '';
        opt.textContent = d.label || `Microphone ${idx + 1}`;
        deviceSelect.appendChild(opt);
      });
      // refresh outputs as well
      const outputs2 = devices2.filter(d => d.kind === 'audiooutput');
      availableOutputs = outputs2;
      availableInputs = mics2;
      if (!preferredOutputId && outputs2.length) preferredOutputId = outputs2[0].deviceId;
      logDebug('enumerateDevices (after permission)', `inputs=${mics2.length}`, `outputs=${outputs2.length}`, `preferred=${preferredOutputId || '<none>'}`);
    }
  } catch (e) {
    console.warn('enumerateDevices failed', e);
  }
}

// Try to set preferred output on the remote audio element. This requires setSinkId support (secure contexts)
async function trySetPreferredOutput() {
  if (!remoteAudioEl) return;
  // if browser supports setSinkId
  if (typeof remoteAudioEl.setSinkId === 'function') {
    const id = preferredOutputId || (availableOutputs && availableOutputs.length ? availableOutputs[0].deviceId : null);
    if (id) {
      try {
        await remoteAudioEl.setSinkId(id);
        console.log('remoteAudio setSinkId ->', id);
        return;
      } catch (e) {
        console.warn('setSinkId failed', e);
      }
    }
  }

  // Cordova Android fallback: try to toggle native audio routing via a plugin if available
  try {
    if (window && window.cordova && cordova.platformId === 'android') {
      // Many audiomanager plugins expose an exec call; try a few common names but fail silently if not present
      try {
        // example: cordova-plugin-audio-mode or cordova-audio-toggle
        cordova.exec(() => console.log('cordova audio routing success'), (err) => console.log('cordova audio routing failed', err), 'AudioMode', 'setSpeakerphoneOn', [false]);
      } catch (e) {
        try { cordova.exec(() => {}, () => {}, 'AudioToggle', 'setSpeaker', [false]); } catch (ee) { /* ignore */ }
      }
    }
  } catch (e) { /* ignore */ }
}

async function getUserMediaWithSelectedDevice() {
  if (micsDisabled) {
    // Prevent opening the microphone while disabled; callers that want to capture should re-enable first.
    throw new Error('Microphone is disabled until the next call is started or answered');
  }
  // ensure we have fresh devices (may prompt for permission once)
  try { await enumerateDevices(true); } catch (e) { logDebug('enumerateDevices before getUserMedia failed', e); }

  // prefer explicit user selection if present
  let deviceId = deviceSelect && deviceSelect.value ? deviceSelect.value : null;

  // otherwise pick a preferred input (headset/built-in) heuristically
  if (!deviceId && Array.isArray(availableInputs) && availableInputs.length) {
    const preferredKeywords = ['headset', 'headphone', 'earpiece', 'receiver', 'phone', 'wired', 'mic', 'microphone', 'builtin', 'internal'];
    let picked = null;
    for (const k of preferredKeywords) {
      const found = availableInputs.find(d => (d.label || '').toLowerCase().includes(k));
      if (found) { picked = found; break; }
    }
    if (!picked) picked = availableInputs[0];
    deviceId = picked.deviceId || null;
    logDebug('getUserMediaWithSelectedDevice: picked device', deviceId, picked && picked.label ? picked.label : '<no-label>');
  }

  const constraints = deviceId ? { audio: { deviceId: { exact: deviceId } } } : { audio: true };

  // On Cordova Android, try to set AudioManager into IN_COMMUNICATION mode before requesting mic
  try { await ensureAudioModeForCall(); } catch (e) { logDebug('ensureAudioModeForCall failed', e); }

  try {
    const s = await navigator.mediaDevices.getUserMedia(constraints);
    // persist user selection
    try { if (deviceSelect && deviceSelect.value) localStorage.setItem('preferredMic', deviceSelect.value); } catch (e) {}
    return s;
  } catch (e) {
    logDebug('getUserMedia failed with constraints', constraints, e.name || e.message);
    // fallback: try without exact deviceId
    try {
      const s2 = await navigator.mediaDevices.getUserMedia({ audio: true });
      return s2;
    } catch (e2) {
      throw e2;
    }
  }
}

// Try to set Android AudioManager to in-communication mode and disable speakerphone (best-effort)
async function ensureAudioModeForCall() {
  if (!(window && window.cordova && cordova.platformId === 'android')) return;
  try {
    const execPromise = (service, action, args) => new Promise((resolve, reject) => {
      try { cordova.exec(resolve, reject, service, action, args || []); } catch (e) { reject(e); }
    });

    // try common plugin/service names
    try {
      await execPromise('AudioMode', 'setMode', ['in_communication']);
      await execPromise('AudioMode', 'setSpeakerphoneOn', [false]);
      logDebug('ensureAudioModeForCall: AudioMode.exec succeeded');
      return;
    } catch (e) {
      try {
        await execPromise('AudioToggle', 'setMode', ['in_communication']);
        await execPromise('AudioToggle', 'setSpeaker', [false]);
        logDebug('ensureAudioModeForCall: AudioToggle.exec succeeded');
        return;
      } catch (ee) {
        logDebug('ensureAudioModeForCall: no cordova audio plugin available', ee && ee.message);
      }
    }
  } catch (e) { logDebug('ensureAudioModeForCall error', e); }
}

function handleGetUserMediaError(e) {
  console.error('getUserMedia error', e);
  if (e && e.name === 'NotAllowedError') {
    alert('Microphone access was blocked. Check browser permission and OS privacy settings, then reload the page.');
  } else if (e && (e.name === 'NotFoundError' || e.name === 'OverconstrainedError')) {
    alert('No microphone found matching the selected device. Check your microphone or choose a different device.');
  } else if (e && e.name === 'NotReadableError') {
    alert('Microphone is already in use by another application. Close other apps and try again.');
  } else {
    alert('Could not access microphone: ' + (e && e.message ? e.message : e));
  }
  console.info('Tip: serve this page over https or use http://localhost to allow getUserMedia. In PowerShell you can run:');
  console.info("python -m http.server 8000  # then open http://localhost:8000/");
}

// End of app.js
