require('dotenv').config();

const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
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

if (!DEEPGRAM_API_KEY) {
  console.warn('[warn] DEEPGRAM_API_KEY ยังไม่ได้ตั้งค่า — การถอดเสียงจะไม่ทำงาน (ดู README)');
}
console.log(`[info] ผู้ให้บริการแปล: ${TRANSLATE_PROVIDER}${TRANSLATE_PROVIDER === 'mymemory' ? ' (ฟรี ไม่ต้องคีย์)' : ''}`);

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/healthz', (_req, res) => {
  res.json({
    ok: true,
    deepgram: Boolean(DEEPGRAM_API_KEY),
    translate: true, // ใช้ MyMemory ฟรีได้เสมอแม้ไม่มีคีย์
    translateProvider: TRANSLATE_PROVIDER,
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

wss.on('connection', (client) => {
  console.log('[ws] client connected');

  let dg = null;            // Deepgram live connection
  let keepAlive = null;     // interval สำหรับกัน Deepgram ตัดการเชื่อมต่อ
  let started = false;
  let sourceLang = 'th';
  let targetLang = 'en';

  // throttle การแปลของ interim result เพื่อไม่ให้ยิง Google ถี่เกินไป
  let lastInterimAt = 0;
  let interimSeq = 0;

  function send(obj) {
    if (client.readyState === client.OPEN) {
      client.send(JSON.stringify(obj));
    }
  }

  function startDeepgram() {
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
      keepAlive = setInterval(() => {
        try { dg.keepAlive(); } catch (_) {}
      }, 8000);
    });

    dg.on(LiveTranscriptionEvents.Transcript, async (data) => {
      const alt = data?.channel?.alternatives?.[0];
      const text = alt?.transcript?.trim();
      if (!text) return;

      const isFinal = data.is_final === true;

      if (isFinal) {
        // ถอดเสียงนิ่งแล้ว -> แปลแบบเต็มความถูกต้อง
        const translation = await translateText(text, sourceLang, targetLang);
        send({ type: 'final', original: text, translation, source: sourceLang, target: targetLang });
      } else {
        // interim: ส่งต้นฉบับขึ้นจอทันทีให้รู้สึกเร็ว
        send({ type: 'interim', original: text, translation: null });
        // provider ที่เป็น LLM: ไม่แปล interim (ช้า/เปลืองโทเคน) รอแปลตอน final
        if (PROVIDER_IS_LLM) return;
        // provider แบบ API เร็ว: แปล interim แบบ throttle ให้เห็นคำแปลสด
        const now = Date.now();
        if (now - lastInterimAt > 700) {
          lastInterimAt = now;
          const seq = ++interimSeq;
          const translation = await translateText(text, sourceLang, targetLang);
          // ส่งเฉพาะถ้ายังเป็น interim ล่าสุด (กันคำแปลเก่ามาทับ)
          if (seq === interimSeq && translation) {
            send({ type: 'interim', original: text, translation });
          }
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

  function stopDeepgram() {
    if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
    if (dg) {
      try { dg.finish(); } catch (_) {}
      dg = null;
    }
    started = false;
  }

  client.on('message', (message, isBinary) => {
    if (isBinary) {
      // ก้อนเสียง PCM 16-bit ส่งต่อให้ Deepgram
      if (dg && started) {
        try { dg.send(message); } catch (_) {}
      }
      return;
    }

    // ข้อความควบคุม (JSON)
    let msg;
    try { msg = JSON.parse(message.toString()); } catch (_) { return; }

    if (msg.type === 'start') {
      sourceLang = msg.source === 'en' ? 'en' : 'th';
      targetLang = sourceLang === 'th' ? 'en' : 'th';
      stopDeepgram();
      startDeepgram();
    } else if (msg.type === 'stop') {
      stopDeepgram();
      send({ type: 'status', state: 'stopped' });
    }
  });

  client.on('close', () => {
    console.log('[ws] client disconnected');
    stopDeepgram();
  });

  client.on('error', () => stopDeepgram());
});

server.listen(PORT, () => {
  console.log(`\n  Live Subtitle ทำงานที่  http://localhost:${PORT}\n`);
});
