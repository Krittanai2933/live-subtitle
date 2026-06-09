require('dotenv').config();

const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');

const PORT = process.env.PORT || 3100;
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY;
const GOOGLE_TRANSLATE_API_KEY = process.env.GOOGLE_TRANSLATE_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
// อีเมล (ไม่บังคับ) ช่วยเพิ่มโควตา MyMemory ฟรีจาก 5,000 -> 50,000 คำ/วัน
const MYMEMORY_EMAIL = process.env.MYMEMORY_EMAIL || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-4-5-20251001';

// โหมดถอดเสียง: 'deepgram' (STT แยก + แปลทีหลัง) หรือ 'gemini-live' (Gemini ฟัง+แปลในตัว)
const STT_MODE = process.env.STT_MODE || 'deepgram';
const GEMINI_LIVE_MODEL = process.env.GEMINI_LIVE_MODEL || 'gemini-3.1-flash-live-preview';

// เลือกผู้ให้บริการแปลอัตโนมัติตามคีย์ที่ใส่ (สั่งทับด้วย TRANSLATE_PROVIDER ได้)
// ลำดับ: Gemini (ฟรี+ดี) > Claude > Google > MyMemory (ฟรี ไม่ต้องคีย์)
const TRANSLATE_PROVIDER =
  process.env.TRANSLATE_PROVIDER ||
  (GEMINI_API_KEY ? 'gemini'
    : ANTHROPIC_API_KEY ? 'claude'
    : GOOGLE_TRANSLATE_API_KEY ? 'google'
    : 'mymemory');

// provider ที่เป็น LLM จะแปลเฉพาะตอนจบประโยค (final) เพื่อลด latency/ค่าใช้จ่าย
const LLM_PROVIDERS = new Set(['gemini', 'claude']);
const PROVIDER_IS_LLM = LLM_PROVIDERS.has(TRANSLATE_PROVIDER);

if (STT_MODE === 'gemini-live') {
  console.log(`[info] โหมดถอดเสียง: gemini-live (${GEMINI_LIVE_MODEL}) — Gemini ฟัง+แปลในตัว`);
  if (!GEMINI_API_KEY) console.warn('[warn] โหมด gemini-live ต้องมี GEMINI_API_KEY');
} else {
  console.log('[info] โหมดถอดเสียง: deepgram');
  if (!DEEPGRAM_API_KEY) console.warn('[warn] DEEPGRAM_API_KEY ยังไม่ได้ตั้งค่า — การถอดเสียงจะไม่ทำงาน (ดู README)');
  console.log(`[info] ผู้ให้บริการแปล: ${TRANSLATE_PROVIDER}${TRANSLATE_PROVIDER === 'mymemory' ? ' (ฟรี ไม่ต้องคีย์)' : ''}`);
}

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/healthz', (_req, res) => {
  res.json({
    ok: true,
    sttMode: STT_MODE,
    deepgram: Boolean(DEEPGRAM_API_KEY),
    gemini: Boolean(GEMINI_API_KEY),
    translate: true, // ใช้ MyMemory ฟรีได้เสมอแม้ไม่มีคีย์
    translateProvider: STT_MODE === 'gemini-live' ? 'gemini-live (in-engine)' : TRANSLATE_PROVIDER,
  });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const deepgram = DEEPGRAM_API_KEY ? createClient(DEEPGRAM_API_KEY) : null;

/** แปลด้วย Google Cloud Translation API v2 (ใช้ API key) — คุณภาพสูง */
async function translateGoogle(text, source, target) {
  const url = `https://translation.googleapis.com/language/translate/v2?key=${GOOGLE_TRANSLATE_API_KEY}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: text, source, target, format: 'text' }),
  });
  if (!res.ok) {
    console.error('[translate:google] HTTP', res.status, (await res.text()).slice(0, 200));
    return '';
  }
  const json = await res.json();
  return json?.data?.translations?.[0]?.translatedText || '';
}

/** แปลด้วย MyMemory — ฟรี ไม่ต้องคีย์ (5,000 คำ/วัน, ใส่อีเมลได้ 50,000) */
async function translateMyMemory(text, source, target) {
  const params = new URLSearchParams({ q: text, langpair: `${source}|${target}` });
  if (MYMEMORY_EMAIL) params.set('de', MYMEMORY_EMAIL);
  const res = await fetch(`https://api.mymemory.translated.net/get?${params.toString()}`);
  if (!res.ok) {
    console.error('[translate:mymemory] HTTP', res.status);
    return '';
  }
  const json = await res.json();
  const out = json?.responseData?.translatedText || '';
  // MyMemory บางทีส่งข้อความเตือนโควตามาในช่องคำแปล
  if (/MYMEMORY WARNING|QUOTA/i.test(out)) {
    console.warn('[translate:mymemory]', out);
    return '';
  }
  return out;
}

const LANG_NAME = { th: 'Thai', en: 'English' };

/** สร้าง prompt สำหรับ LLM ให้แปลแบบซับไตเติลที่เป็นธรรมชาติ */
function buildPrompt(text, source, target) {
  return (
    `You are a professional live-subtitle translator. ` +
    `Translate the ${LANG_NAME[source]} text below into natural, fluent, conversational ${LANG_NAME[target]} ` +
    `suitable for on-screen subtitles. Keep the same tone and meaning. ` +
    `Output ONLY the translation — no quotes, labels, explanations, or extra text.\n\n` +
    `Text: ${text}`
  );
}

/** แปลด้วย Google Gemini (free tier ที่ aistudio.google.com) — คุณภาพสูง */
async function translateGemini(text, source, target) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: buildPrompt(text, source, target) }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 256 },
    }),
  });
  if (!res.ok) {
    console.error('[translate:gemini] HTTP', res.status, (await res.text()).slice(0, 200));
    return '';
  }
  const json = await res.json();
  return (json?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
}

/** แปลด้วย Anthropic Claude (Haiku เพื่อความเร็ว) — คุณภาพสูง เก่งภาษาไทย */
async function translateClaude(text, source, target) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 256,
      system:
        'You are a professional live-subtitle translator. Output ONLY the translation — ' +
        'no quotes, labels, or explanations. Keep it natural and conversational for on-screen subtitles.',
      messages: [{ role: 'user', content: `Translate this ${LANG_NAME[source]} to ${LANG_NAME[target]}:\n${text}` }],
    }),
  });
  if (!res.ok) {
    console.error('[translate:claude] HTTP', res.status, (await res.text()).slice(0, 200));
    return '';
  }
  const json = await res.json();
  return (json?.content?.[0]?.text || '').trim();
}

const PROVIDERS = {
  google: translateGoogle,
  gemini: translateGemini,
  claude: translateClaude,
  mymemory: translateMyMemory,
};

/**
 * แปลข้อความด้วย provider ที่เลือกไว้ (อัตโนมัติตามคีย์ที่ใส่)
 * คืนค่า "" ถ้าแปลไม่ได้
 */
async function translateText(text, source, target) {
  if (!text || !text.trim()) return '';
  try {
    const fn = PROVIDERS[TRANSLATE_PROVIDER] || translateMyMemory;
    return await fn(text, source, target);
  } catch (err) {
    console.error('[translate] error', err.message);
    return '';
  }
}

// ============================================================
//  Engine: Deepgram (STT สตรีม) + แปลด้วย provider ที่เลือก
// ============================================================
function createDeepgramEngine({ send, sourceLang, targetLang }) {
  let dg = null;
  let keepAlive = null;
  let started = false;
  let lastInterimAt = 0;   // throttle การแปล interim
  let interimSeq = 0;

  function start() {
    if (!deepgram) {
      send({ type: 'error', message: 'เซิร์ฟเวอร์ยังไม่ได้ตั้งค่า DEEPGRAM_API_KEY' });
      return;
    }
    dg = deepgram.listen.live({
      model: 'nova-2',
      language: sourceLang,
      smart_format: true,
      punctuate: true,
      interim_results: true,
      endpointing: 300,
      encoding: 'linear16',
      sample_rate: 16000,
      channels: 1,
    });

    dg.on(LiveTranscriptionEvents.Open, () => {
      console.log(`[dg] open (source=${sourceLang} -> target=${targetLang})`);
      started = true;
      send({ type: 'status', state: 'listening' });
      keepAlive = setInterval(() => { try { dg.keepAlive(); } catch (_) {} }, 8000);
    });

    dg.on(LiveTranscriptionEvents.Transcript, async (data) => {
      const text = data?.channel?.alternatives?.[0]?.transcript?.trim();
      if (!text) return;

      if (data.is_final === true) {
        const translation = await translateText(text, sourceLang, targetLang);
        send({ type: 'final', original: text, translation, source: sourceLang, target: targetLang });
      } else {
        send({ type: 'interim', original: text, translation: null });
        if (PROVIDER_IS_LLM) return; // LLM แปลแค่ตอน final
        const now = Date.now();
        if (now - lastInterimAt > 700) {
          lastInterimAt = now;
          const seq = ++interimSeq;
          const translation = await translateText(text, sourceLang, targetLang);
          if (seq === interimSeq && translation) send({ type: 'interim', original: text, translation });
        }
      }
    });

    dg.on(LiveTranscriptionEvents.Error, (err) => {
      console.error('[dg] error', err);
      send({ type: 'error', message: 'Deepgram error: ' + (err?.message || 'unknown') });
    });

    dg.on(LiveTranscriptionEvents.Close, () => {
      console.log('[dg] closed');
      if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
      started = false;
    });
  }

  function sendAudio(buf) {
    if (dg && started) { try { dg.send(buf); } catch (_) {} }
  }

  function stop() {
    if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
    if (dg) { try { dg.finish(); } catch (_) {} dg = null; }
    started = false;
  }

  return { start, stop, sendAudio };
}

// ============================================================
//  Engine: Gemini Live — ฟังเสียง + แปลในตัว (ไม่ต้องใช้ Deepgram)
//  อ่าน inputTranscription = ต้นฉบับ, outputTranscription = คำแปล
// ============================================================
function createGeminiLiveEngine({ send, sourceLang, targetLang }) {
  let gws = null;
  let started = false;
  let curInput = '';   // ต้นฉบับสะสมในเทิร์นนี้
  let curOutput = '';  // คำแปลสะสมในเทิร์นนี้

  const srcName = LANG_NAME[sourceLang];
  const tgtName = LANG_NAME[targetLang];
  const systemText =
    `You are a real-time speech translator for live subtitles. ` +
    `The speaker is talking in ${srcName}. Translate everything they say into natural, fluent ${tgtName}. ` +
    `Speak ONLY the ${tgtName} translation — never answer questions, never add commentary, greetings, ` +
    `or repeat the ${srcName}. Just translate continuously as they speak.`;

  function flushFinal() {
    if (curInput.trim() || curOutput.trim()) {
      send({ type: 'final', original: curInput.trim(), translation: curOutput.trim(), source: sourceLang, target: targetLang });
    }
    curInput = '';
    curOutput = '';
  }

  function start() {
    if (!GEMINI_API_KEY) {
      send({ type: 'error', message: 'โหมด gemini-live ต้องตั้งค่า GEMINI_API_KEY' });
      return;
    }
    const url =
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=' +
      GEMINI_API_KEY;
    gws = new WebSocket(url);

    gws.on('open', () => {
      gws.send(JSON.stringify({
        setup: {
          model: 'models/' + GEMINI_LIVE_MODEL,
          generationConfig: { responseModalities: ['AUDIO'] }, // รุ่น live ต้องมี AUDIO (เสียงถูกทิ้ง)
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: { parts: [{ text: systemText }] },
        },
      }));
    });

    gws.on('message', (data) => {
      let j;
      try { j = JSON.parse(data.toString()); } catch (_) { return; }

      if (j.setupComplete) {
        console.log(`[gemini-live] setup (source=${sourceLang} -> target=${targetLang})`);
        started = true;
        send({ type: 'status', state: 'listening' });
        return;
      }
      const sc = j.serverContent;
      if (!sc) return;

      if (sc.inputTranscription?.text) {
        curInput += sc.inputTranscription.text;
        send({ type: 'interim', original: curInput, translation: curOutput || null });
      }
      if (sc.outputTranscription?.text) {
        curOutput += sc.outputTranscription.text;
        send({ type: 'interim', original: curInput, translation: curOutput });
      }
      if (sc.turnComplete) flushFinal();
    });

    gws.on('error', (e) => {
      console.error('[gemini-live] error', e.message);
      send({ type: 'error', message: 'Gemini Live error: ' + e.message });
    });

    gws.on('close', (code, reason) => {
      console.log('[gemini-live] closed code=' + code + (reason?.length ? ' ' + reason.toString() : ''));
      started = false;
    });
  }

  function sendAudio(buf) {
    if (!gws || gws.readyState !== WebSocket.OPEN || !started) return;
    const b64 = Buffer.from(buf).toString('base64');
    gws.send(JSON.stringify({
      realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: b64 } },
    }));
  }

  function stop() {
    started = false;
    if (gws) { try { gws.close(); } catch (_) {} gws = null; }
  }

  return { start, stop, sendAudio };
}

wss.on('connection', (client) => {
  console.log('[ws] client connected');

  let engine = null;
  let sourceLang = 'th';
  let targetLang = 'en';

  function send(obj) {
    if (client.readyState === client.OPEN) client.send(JSON.stringify(obj));
  }

  function stopEngine() {
    if (engine) { engine.stop(); engine = null; }
  }

  function startEngine() {
    stopEngine();
    const opts = { send, sourceLang, targetLang };
    engine = STT_MODE === 'gemini-live'
      ? createGeminiLiveEngine(opts)
      : createDeepgramEngine(opts);
    engine.start();
  }

  client.on('message', (message, isBinary) => {
    if (isBinary) {
      if (engine) engine.sendAudio(message); // ก้อนเสียง PCM 16-bit
      return;
    }
    let msg;
    try { msg = JSON.parse(message.toString()); } catch (_) { return; }

    if (msg.type === 'start') {
      sourceLang = msg.source === 'en' ? 'en' : 'th';
      targetLang = sourceLang === 'th' ? 'en' : 'th';
      startEngine();
    } else if (msg.type === 'stop') {
      stopEngine();
      send({ type: 'status', state: 'stopped' });
    }
  });

  client.on('close', () => {
    console.log('[ws] client disconnected');
    stopEngine();
  });

  client.on('error', () => stopEngine());
});

server.listen(PORT, () => {
  console.log(`\n  Live Subtitle ทำงานที่  http://localhost:${PORT}\n`);
});
