const configuration = {
  iceServers: [
    { urls: ['stun:stun1.l.google.com:19302', 'stun:stun2.l.google.com:19302'] },
    {
      urls: [
        'turn:openrelay.metered.ca:80',
        'turn:openrelay.metered.ca:443',
        'turn:openrelay.metered.ca:443?transport=tcp',
      ],
      username: 'openrelayproject',
      credential: 'openrelayproject',
    },
  ],
  iceCandidatePoolSize: 10,
};

const els = {
  lobby: document.getElementById('lobby'),
  call: document.getElementById('call'),
  lobbyForm: document.getElementById('lobbyForm'),
  displayName: document.getElementById('displayName'),
  startCallBtn: document.getElementById('startCallBtn'),
  showJoinBtn: document.getElementById('showJoinBtn'),
  joinPanel: document.getElementById('joinPanel'),
  joinInput: document.getElementById('joinInput'),
  joinCallBtn: document.getElementById('joinCallBtn'),
  lobbyStatus: document.getElementById('lobbyStatus'),
  localVideo: document.getElementById('localVideo'),
  remoteVideo: document.getElementById('remoteVideo'),
  remotePlaceholder: document.getElementById('remotePlaceholder'),
  remotePlaceholderText: document.getElementById('remotePlaceholderText'),
  localNameBadge: document.getElementById('localNameBadge'),
  connectionStatus: document.getElementById('connectionStatus'),
  connectionLabel: document.getElementById('connectionLabel'),
  callTimer: document.getElementById('callTimer'),
  copyLinkBtn: document.getElementById('copyLinkBtn'),
  muteBtn: document.getElementById('muteBtn'),
  cameraBtn: document.getElementById('cameraBtn'),
  flipBtn: document.getElementById('flipBtn'),
  screenBtn: document.getElementById('screenBtn'),
  hangupBtn: document.getElementById('hangupBtn'),
  toast: document.getElementById('toast'),
};

let peerConnection = null;
let localStream = null;
let remoteStream = null;
let roomId = null;
let roomUnsubs = [];
let isCaller = false;
let facingMode = 'user';
let screenTrack = null;
let cameraTrack = null;
let callStartedAt = null;
let timerInterval = null;
let toastTimer = null;
let displayName = '';

function waitForFirebase() {
  return new Promise((resolve, reject) => {
    let attempts = 0;
    const tick = () => {
      if (typeof firebase !== 'undefined' && firebase.apps && firebase.apps.length) {
        resolve();
        return;
      }
      attempts += 1;
      if (attempts > 80) {
        reject(new Error('Firebase failed to load. Open this app from your Firebase Hosting URL.'));
        return;
      }
      setTimeout(tick, 100);
    };
    tick();
  });
}

function showToast(message, ms = 2400) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, ms);
}

function setLobbyStatus(message, isError = false) {
  els.lobbyStatus.textContent = message || '';
  els.lobbyStatus.classList.toggle('is-error', Boolean(isError));
}

function setConnectionState(state, label) {
  els.connectionStatus.className = `conn conn--${state}`;
  els.connectionLabel.textContent = label;
}

function parseRoomId(raw) {
  const value = (raw || '').trim();
  if (!value) return null;
  try {
    if (value.includes('://') || value.startsWith('/') || value.includes('?')) {
      const url = new URL(value, window.location.origin);
      return url.searchParams.get('room') || value;
    }
  } catch (_) {
    /* treat as plain id */
  }
  const match = value.match(/[?&]room=([^&]+)/);
  if (match) return decodeURIComponent(match[1]);
  return value;
}

function roomUrl(id) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', id);
  return url.toString();
}

function showCallUI() {
  els.lobby.hidden = true;
  els.call.hidden = false;
  els.localNameBadge.textContent = displayName || 'You';
  els.localVideo.classList.toggle('is-mirrored', facingMode === 'user' && !screenTrack);
}

function showLobbyUI() {
  els.call.hidden = true;
  els.lobby.hidden = false;
  stopTimer();
}

function startTimer() {
  callStartedAt = Date.now();
  els.callTimer.hidden = false;
  clearInterval(timerInterval);
  timerInterval = setInterval(() => {
    const seconds = Math.floor((Date.now() - callStartedAt) / 1000);
    const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
    const ss = String(seconds % 60).padStart(2, '0');
    els.callTimer.textContent = `${mm}:${ss}`;
  }, 1000);
}

function stopTimer() {
  clearInterval(timerInterval);
  timerInterval = null;
  callStartedAt = null;
  els.callTimer.hidden = true;
  els.callTimer.textContent = '00:00';
}

async function openMedia(constraints = { video: { facingMode }, audio: true }) {
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  localStream = stream;
  cameraTrack = stream.getVideoTracks()[0] || null;
  els.localVideo.srcObject = stream;
  els.localVideo.classList.toggle('is-mirrored', facingMode === 'user');
  return stream;
}

function ensureRemoteStream() {
  if (!remoteStream) {
    remoteStream = new MediaStream();
    els.remoteVideo.srcObject = remoteStream;
  }
}

function onRemoteTrack(event) {
  ensureRemoteStream();
  event.streams[0].getTracks().forEach((track) => {
    const already = remoteStream.getTracks().some((t) => t.id === track.id);
    if (!already) remoteStream.addTrack(track);
  });
  els.remotePlaceholder.hidden = true;
  if (!callStartedAt) startTimer();
}

function cleanupUnsubs() {
  roomUnsubs.forEach((unsub) => {
    try { unsub(); } catch (_) { /* ignore */ }
  });
  roomUnsubs = [];
}

function registerPeerConnectionListeners() {
  peerConnection.addEventListener('connectionstatechange', () => {
    const state = peerConnection.connectionState;
    if (state === 'connected') {
      setConnectionState('connected', 'Connected');
      els.remotePlaceholder.hidden = true;
      if (!callStartedAt) startTimer();
    } else if (state === 'connecting' || state === 'checking') {
      setConnectionState('connecting', 'Connecting…');
    } else if (state === 'disconnected') {
      setConnectionState('connecting', 'Reconnecting…');
    } else if (state === 'failed') {
      setConnectionState('failed', 'Connection failed');
      showToast('Connection failed. Try leaving and rejoining.');
    } else if (state === 'closed') {
      setConnectionState('idle', 'Call ended');
    }
  });

  peerConnection.addEventListener('iceconnectionstatechange', () => {
    const ice = peerConnection.iceConnectionState;
    if (ice === 'failed') {
      setConnectionState('failed', 'Network issue');
      peerConnection.restartIce?.();
    }
  });
}

async function collectIceCandidates(roomRef, localName, remoteName) {
  const candidatesCollection = roomRef.collection(localName);

  peerConnection.addEventListener('icecandidate', (event) => {
    if (!event.candidate) return;
    candidatesCollection.add(event.candidate.toJSON());
  });

  const unsub = roomRef.collection(remoteName).onSnapshot((snapshot) => {
    snapshot.docChanges().forEach(async (change) => {
      if (change.type !== 'added' || !peerConnection) return;
      try {
        await peerConnection.addIceCandidate(new RTCIceCandidate(change.doc.data()));
      } catch (err) {
        console.warn('Failed to add ICE candidate', err);
      }
    });
  });
  roomUnsubs.push(unsub);
}

async function createRoom() {
  const db = firebase.firestore();
  const roomRef = db.collection('rooms').doc();

  peerConnection = new RTCPeerConnection(configuration);
  registerPeerConnectionListeners();
  localStream.getTracks().forEach((track) => peerConnection.addTrack(track, localStream));
  peerConnection.addEventListener('track', onRemoteTrack);

  await collectIceCandidates(roomRef, 'callerCandidates', 'calleeCandidates');

  const offer = await peerConnection.createOffer();
  await peerConnection.setLocalDescription(offer);

  await roomRef.set({
    offer: { type: offer.type, sdp: offer.sdp },
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    hostName: displayName,
  });

  roomId = roomRef.id;
  isCaller = true;
  history.replaceState(null, '', roomUrl(roomId));

  const unsub = roomRef.onSnapshot(async (snapshot) => {
    const data = snapshot.data();
    if (!peerConnection || peerConnection.remoteDescription || !data?.answer) return;
    await peerConnection.setRemoteDescription(new RTCSessionDescription(data.answer));
  });
  roomUnsubs.push(unsub);

  setConnectionState('connecting', 'Waiting for guest…');
  els.remotePlaceholderText.textContent = 'Share the invite link — waiting for them to join…';
  showToast('Invite ready — tap Copy invite');
}

async function joinRoomById(id) {
  const db = firebase.firestore();
  const roomRef = db.collection('rooms').doc(id);
  const roomSnapshot = await roomRef.get();

  if (!roomSnapshot.exists) {
    throw new Error('That room does not exist or the call has ended.');
  }

  const data = roomSnapshot.data();
  if (!data?.offer) {
    throw new Error('This room is not ready yet. Ask the host to start the call again.');
  }
  if (data.answer) {
    throw new Error('This call already has two people. Ask for a new invite.');
  }

  peerConnection = new RTCPeerConnection(configuration);
  registerPeerConnectionListeners();
  localStream.getTracks().forEach((track) => peerConnection.addTrack(track, localStream));
  peerConnection.addEventListener('track', onRemoteTrack);

  await collectIceCandidates(roomRef, 'calleeCandidates', 'callerCandidates');

  await peerConnection.setRemoteDescription(new RTCSessionDescription(data.offer));
  const answer = await peerConnection.createAnswer();
  await peerConnection.setLocalDescription(answer);

  await roomRef.update({
    answer: { type: answer.type, sdp: answer.sdp },
    guestName: displayName,
  });

  roomId = id;
  isCaller = false;
  history.replaceState(null, '', roomUrl(roomId));

  const host = data.hostName ? ` with ${data.hostName}` : '';
  setConnectionState('connecting', 'Connecting…');
  els.remotePlaceholderText.textContent = `Joining${host}…`;
}

async function prepareAndEnter(asHost, joinId) {
  displayName = els.displayName.value.trim() || 'Guest';
  localStorage.setItem('crimsonvideo-name', displayName);

  els.startCallBtn.disabled = true;
  els.joinCallBtn.disabled = true;
  setLobbyStatus(asHost ? 'Starting camera…' : 'Joining call…');

  try {
    await waitForFirebase();
    await openMedia();
    ensureRemoteStream();
    showCallUI();
    setConnectionState('connecting', asHost ? 'Creating room…' : 'Joining…');

    if (asHost) {
      await createRoom();
    } else {
      await joinRoomById(joinId);
    }
    setLobbyStatus('');
  } catch (err) {
    console.error(err);
    await hardReset(false);
    const message = err?.message || 'Something went wrong. Please try again.';
    setLobbyStatus(message, true);
    showToast(message, 3200);
  } finally {
    els.startCallBtn.disabled = false;
    els.joinCallBtn.disabled = false;
  }
}

async function toggleMute() {
  if (!localStream) return;
  const audio = localStream.getAudioTracks()[0];
  if (!audio) return;
  audio.enabled = !audio.enabled;
  const muted = !audio.enabled;
  els.muteBtn.setAttribute('aria-pressed', String(muted));
  els.muteBtn.querySelector('.ctrl__label').textContent = muted ? 'Unmute' : 'Mute';
  showToast(muted ? 'Microphone muted' : 'Microphone on');
}

async function toggleCamera() {
  if (!localStream) return;
  const video = localStream.getVideoTracks().find((t) => t !== screenTrack) || localStream.getVideoTracks()[0];
  if (!video) return;
  video.enabled = !video.enabled;
  const off = !video.enabled;
  els.cameraBtn.setAttribute('aria-pressed', String(off));
  els.cameraBtn.querySelector('.ctrl__label').textContent = off ? 'Cam on' : 'Camera';
  showToast(off ? 'Camera off' : 'Camera on');
}

async function flipCamera() {
  if (!localStream || screenTrack) return;
  if (!navigator.mediaDevices?.getUserMedia) return;

  facingMode = facingMode === 'user' ? 'environment' : 'user';
  try {
    const newStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: facingMode } },
      audio: false,
    });
    const newTrack = newStream.getVideoTracks()[0];
    const oldTrack = localStream.getVideoTracks()[0];
    if (oldTrack) {
      localStream.removeTrack(oldTrack);
      oldTrack.stop();
    }
    localStream.addTrack(newTrack);
    cameraTrack = newTrack;
    els.localVideo.srcObject = localStream;
    els.localVideo.classList.toggle('is-mirrored', facingMode === 'user');

    const sender = peerConnection?.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (sender) await sender.replaceTrack(newTrack);
    showToast(facingMode === 'user' ? 'Front camera' : 'Rear camera');
  } catch (err) {
    console.error(err);
    facingMode = facingMode === 'user' ? 'environment' : 'user';
    showToast('Could not flip camera on this device');
  }
}

async function toggleScreenShare() {
  if (!peerConnection || !localStream) return;

  const sender = peerConnection.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (!sender) return;

  if (screenTrack) {
    screenTrack.stop();
    screenTrack = null;
    if (cameraTrack) {
      await sender.replaceTrack(cameraTrack);
      if (!localStream.getVideoTracks().includes(cameraTrack)) {
        localStream.addTrack(cameraTrack);
      }
      els.localVideo.srcObject = localStream;
      els.localVideo.classList.toggle('is-mirrored', facingMode === 'user');
    }
    els.screenBtn.setAttribute('aria-pressed', 'false');
    els.screenBtn.querySelector('.ctrl__label').textContent = 'Share';
    showToast('Stopped sharing screen');
    return;
  }

  try {
    const displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
    screenTrack = displayStream.getVideoTracks()[0];
    cameraTrack = localStream.getVideoTracks()[0] || cameraTrack;
    await sender.replaceTrack(screenTrack);
    els.localVideo.srcObject = displayStream;
    els.localVideo.classList.remove('is-mirrored');
    els.screenBtn.setAttribute('aria-pressed', 'true');
    els.screenBtn.querySelector('.ctrl__label').textContent = 'Stop';
    showToast('Sharing your screen');
    screenTrack.addEventListener('ended', () => {
      if (screenTrack) toggleScreenShare();
    });
  } catch (err) {
    console.error(err);
    showToast('Screen share cancelled or not available');
  }
}

async function copyInvite() {
  if (!roomId) {
    showToast('No active room yet');
    return;
  }
  const link = roomUrl(roomId);
  try {
    if (navigator.share) {
      await navigator.share({
        title: 'Join my CrimsonVideo call',
        text: `${displayName || 'Someone'} invited you to a CrimsonVideo call`,
        url: link,
      });
      return;
    }
    await navigator.clipboard.writeText(link);
    showToast('Invite link copied');
  } catch (err) {
    if (err?.name === 'AbortError') return;
    try {
      await navigator.clipboard.writeText(link);
      showToast('Invite link copied');
    } catch (_) {
      window.prompt('Copy this invite link:', link);
    }
  }
}

async function deleteRoom(id) {
  if (!id || typeof firebase === 'undefined') return;
  try {
    const db = firebase.firestore();
    const roomRef = db.collection('rooms').doc(id);
    const [callee, caller] = await Promise.all([
      roomRef.collection('calleeCandidates').get(),
      roomRef.collection('callerCandidates').get(),
    ]);
    const deletes = [];
    callee.forEach((doc) => deletes.push(doc.ref.delete()));
    caller.forEach((doc) => deletes.push(doc.ref.delete()));
    await Promise.all(deletes);
    await roomRef.delete();
  } catch (err) {
    console.warn('Room cleanup failed', err);
  }
}

async function hardReset(reloadUrl = true) {
  cleanupUnsubs();

  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  if (screenTrack) {
    screenTrack.stop();
    screenTrack = null;
  }
  if (remoteStream) {
    remoteStream.getTracks().forEach((t) => t.stop());
    remoteStream = null;
  }
  if (peerConnection) {
    peerConnection.close();
    peerConnection = null;
  }

  els.localVideo.srcObject = null;
  els.remoteVideo.srcObject = null;
  els.remotePlaceholder.hidden = false;
  els.remotePlaceholderText.textContent = 'Waiting for the other person…';
  els.muteBtn.setAttribute('aria-pressed', 'false');
  els.muteBtn.querySelector('.ctrl__label').textContent = 'Mute';
  els.cameraBtn.setAttribute('aria-pressed', 'false');
  els.cameraBtn.querySelector('.ctrl__label').textContent = 'Camera';
  els.screenBtn.setAttribute('aria-pressed', 'false');
  els.screenBtn.querySelector('.ctrl__label').textContent = 'Share';
  setConnectionState('idle', 'Getting ready');
  stopTimer();

  const endedRoom = roomId;
  const wasCaller = isCaller;
  roomId = null;
  isCaller = false;
  cameraTrack = null;

  if (wasCaller && endedRoom) {
    await deleteRoom(endedRoom);
  }

  showLobbyUI();

  if (reloadUrl) {
    const url = new URL(window.location.href);
    url.searchParams.delete('room');
    history.replaceState(null, '', url.pathname);
  }
}

async function hangUp() {
  const endedRoom = roomId;
  const wasCaller = isCaller;
  cleanupUnsubs();

  if (localStream) localStream.getTracks().forEach((t) => t.stop());
  if (screenTrack) screenTrack.stop();
  if (remoteStream) remoteStream.getTracks().forEach((t) => t.stop());
  if (peerConnection) peerConnection.close();

  localStream = null;
  remoteStream = null;
  peerConnection = null;
  screenTrack = null;
  cameraTrack = null;
  roomId = null;

  if (wasCaller && endedRoom) await deleteRoom(endedRoom);

  showToast('You left the call');
  const url = new URL(window.location.href);
  url.searchParams.delete('room');
  window.location.href = url.pathname;
}

function wireEvents() {
  const savedName = localStorage.getItem('crimsonvideo-name');
  if (savedName) els.displayName.value = savedName;

  els.showJoinBtn.addEventListener('click', () => {
    els.joinPanel.hidden = !els.joinPanel.hidden;
    if (!els.joinPanel.hidden) els.joinInput.focus();
  });

  els.lobbyForm.addEventListener('submit', (event) => {
    event.preventDefault();
    prepareAndEnter(true);
  });

  els.joinCallBtn.addEventListener('click', () => {
    const id = parseRoomId(els.joinInput.value);
    if (!id) {
      setLobbyStatus('Paste an invite link or room ID first.', true);
      return;
    }
    prepareAndEnter(false, id);
  });

  els.muteBtn.addEventListener('click', toggleMute);
  els.cameraBtn.addEventListener('click', toggleCamera);
  els.flipBtn.addEventListener('click', flipCamera);
  els.screenBtn.addEventListener('click', toggleScreenShare);
  els.hangupBtn.addEventListener('click', hangUp);
  els.copyLinkBtn.addEventListener('click', copyInvite);

  if (navigator.mediaDevices?.getDisplayMedia) {
    els.screenBtn.hidden = false;
  }

  if (navigator.share) {
    els.copyLinkBtn.textContent = 'Share invite';
  }

  window.addEventListener('beforeunload', () => {
    if (roomId && isCaller) {
      // Best-effort; may not complete on mobile
      deleteRoom(roomId);
    }
  });
}

async function boot() {
  wireEvents();

  const params = new URLSearchParams(window.location.search);
  const incomingRoom = params.get('room');
  if (incomingRoom) {
    els.joinPanel.hidden = false;
    els.joinInput.value = incomingRoom;
    setLobbyStatus('Invite detected — enter your name and join.');
  }
}

boot();
