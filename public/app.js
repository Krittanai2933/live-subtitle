// ===== สถานะ =====
let ws = null;
let audioContext = null;
let workletNode = null;
let mediaStream = null;
let recording = false;
let source = 'th';          // ภาษาต้นทาง: 'th' หรือ 'en'
let capScale = 1;
const MAX_PAST_LINES = 3;   // จำนวนบรรทัดเก่าที่โชว์ค้างไว้

// ===== DOM =====
const $ = (id) => document.getElementById(id);
const toggleBtn = $('toggle');
const statusEl = $('status');
const captionsEl = $('captions');
const hintEl = $('hint');

// ===== UI: ทิศทางการแปล =====
$('dir').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  document.querySelectorAll('#dir button').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  source = btn.dataset.source;
  if (recording) { restart(); }
});

// ===== UI: ธีม =====
$('theme').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  document.querySelectorAll('#theme button').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  document.body.dataset.theme = btn.dataset.theme;
});

// ===== UI: ขนาดตัวอักษร =====
$('fontUp').addEventListener('click', () => setScale(capScale + 0.12));
$('fontDown').addEventListener('click', () => setScale(capScale - 0.12));
function setScale(v) {
  capScale = Math.min(2.2, Math.max(0.5, v));
  document.documentElement.style.setProperty('--cap-scale', capScale.toFixed(2));
}

// ===== UI: ซ่อน/แสดงแถบ =====
$('hide').addEventListener('click', () => document.body.classList.add('bar-hidden'));
$('showBar').addEventListener('click', () => document.body.classList.remove('bar-hidden'));
document.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() === 'h' && !e.metaKey && !e.ctrlKey) {
    document.body.classList.toggle('bar-hidden');
  }
});

// ===== ปุ่มหลัก =====
toggleBtn.addEventListener('click', () => {
  if (recording) stop();
  else start();
});

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = 'status ' + cls;
}

// ===== เริ่ม / หยุด =====
async function start() {
  try {
    if (hintEl) hintEl.remove();
    setStatus('กำลังเชื่อมต่อ…', 'idle');

    // 1) ไมโครโฟน + AudioContext ที่ 16kHz
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    audioContext = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
    await audioContext.audioWorklet.addModule('audio-worklet.js');

    const sourceNode = audioContext.createMediaStreamSource(mediaStream);
    workletNode = new AudioWorkletNode(audioContext, 'pcm-worklet');
    workletNode.port.onmessage = (e) => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(e.data);
    };
    sourceNode.connect(workletNode);
    // ไม่ต่อ workletNode ไป destination เพื่อไม่ให้เสียงสะท้อนกลับลำโพง

    // 2) WebSocket ไปยัง backend
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`);

    ws.onopen = () => ws.send(JSON.stringify({ type: 'start', source }));
    ws.onmessage = (e) => handleServerMessage(JSON.parse(e.data));
    ws.onerror = () => setStatus('การเชื่อมต่อผิดพลาด', 'error');
    ws.onclose = () => { if (recording) stop(); };

    recording = true;
    toggleBtn.textContent = '■ หยุด';
    toggleBtn.classList.add('recording');
  } catch (err) {
    console.error(err);
    setStatus('เปิดไมค์ไม่ได้: ' + err.message, 'error');
    cleanup();
  }
}

function stop() {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'stop' }));
  cleanup();
  setStatus('หยุดแล้ว', 'idle');
  toggleBtn.textContent = '▶ เริ่มฟัง';
  toggleBtn.classList.remove('recording');
}

function restart() {
  stop();
  setTimeout(start, 250);
}

function cleanup() {
  recording = false;
  if (workletNode) { workletNode.disconnect(); workletNode = null; }
  if (mediaStream) { mediaStream.getTracks().forEach((t) => t.stop()); mediaStream = null; }
  if (audioContext) { audioContext.close(); audioContext = null; }
  if (ws) { try { ws.close(); } catch (_) {} ws = null; }
}

// ===== รับข้อความจาก server =====
let liveLine = null; // element ของบรรทัดที่กำลังพูด (interim)

function handleServerMessage(msg) {
  switch (msg.type) {
    case 'status':
      if (msg.state === 'listening') setStatus('● กำลังฟัง', 'listening');
      break;
    case 'error':
      setStatus(msg.message, 'error');
      break;
    case 'interim':
      renderLive(msg.original, msg.translation);
      break;
    case 'final':
      commitLine(msg.original, msg.translation);
      break;
  }
}

function renderLive(original, translation) {
  if (!liveLine) {
    liveLine = document.createElement('div');
    liveLine.className = 'line live';
    liveLine.innerHTML = '<div class="original"></div><div class="translation"></div>';
    captionsEl.appendChild(liveLine);
  }
  liveLine.querySelector('.original').textContent = original || '';
  if (translation != null) liveLine.querySelector('.translation').textContent = translation;
  trimLines();
  scrollToBottom();
}

function commitLine(original, translation) {
  if (liveLine) { liveLine.remove(); liveLine = null; }
  const el = document.createElement('div');
  el.className = 'line';
  el.innerHTML = '<div class="original"></div><div class="translation"></div>';
  el.querySelector('.original').textContent = original || '';
  el.querySelector('.translation').textContent = translation || '…';
  captionsEl.appendChild(el);

  // บรรทัดเก่าให้จางลง
  const committed = captionsEl.querySelectorAll('.line:not(.live)');
  committed.forEach((l, i) => {
    if (i < committed.length - 1) l.classList.add('past');
    else l.classList.remove('past');
  });
  trimLines();
  scrollToBottom();
}

function trimLines() {
  const lines = captionsEl.querySelectorAll('.line:not(.live)');
  const excess = lines.length - MAX_PAST_LINES;
  for (let i = 0; i < excess; i++) lines[i].remove();
}

function scrollToBottom() {
  captionsEl.scrollIntoView({ block: 'end' });
}
