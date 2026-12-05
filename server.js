// IVA - Intelligent Virtual Assistant (AI Humane Technologies)
// Prototype: turns field notes, equipment readings and photos into a
// human-approved work order.
//
// The app starts with zero configuration. Without OPENAI_API_KEY it drafts
// work-order lines with the built-in rules engine and the UI shows a
// "key not set" badge. With a key set, drafting and voice-note
// transcription use OpenAI (chat completions + whisper), falling back to
// the rules engine if the API call fails.

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
// Claude on AWS Bedrock. The India inference profile keeps requests in the
// India geography; override with AWS_BEDROCK_MODEL for another profile.
const AWS_REGION = process.env.AWS_REGION || 'ap-south-1';
const AWS_BEDROCK_MODEL = process.env.AWS_BEDROCK_MODEL || 'in.anthropic.claude-haiku-4-5-20251001-v1:0';
const AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || '';
const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || '';
const BEDROCK_SET = Boolean(AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY);
const AI_KEY_SET = Boolean(OPENAI_API_KEY || ANTHROPIC_API_KEY || BEDROCK_SET);

// ---------------------------------------------------------------------------
// Spend cap for paid AI calls (USD, estimated from reported token usage).
// Once the cumulative estimate reaches SPEND_CAP_USD the app stops calling
// the paid API and serves the labeled demo extraction instead. The counter
// persists in a JSON file (USAGE_FILE) so restarts and redeploys keep it.
// AWS Budgets alerts are the backstop; this in-app counter is the enforcement.
// ---------------------------------------------------------------------------
const SPEND_CAP_USD = parseFloat(process.env.SPEND_CAP_USD || '10');
const USAGE_FILE = process.env.USAGE_FILE || path.join(__dirname, 'usage.json');
// Claude Haiku 4.5 on Bedrock, USD per million tokens, with a ~10% safety
// margin over list price ($1.00 in / $5.00 out) for geo-profile pricing drift.
const PRICE_IN_PER_MTOK = 1.1;
const PRICE_OUT_PER_MTOK = 5.5;
// Conservative flat estimate when a call's token usage is unavailable.
const EST_COST_PER_CALL = 0.01;
// Abuse brake: at most this many paid extraction calls per hour, so a burst
// of traffic on the public link cannot burn through the cap in minutes.
const MAX_PAID_CALLS_PER_HOUR = parseInt(process.env.MAX_PAID_CALLS_PER_HOUR || '60', 10);

let usage = { spendUsd: 0, calls: 0, updatedAt: null };
try {
  Object.assign(usage, JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')));
} catch { /* first run: counter starts at zero */ }
const recentPaidCalls = []; // in-memory timestamps for the hourly brake

function saveUsage() {
  try {
    fs.writeFileSync(USAGE_FILE, JSON.stringify(usage));
  } catch (err) {
    console.warn('Usage counter save failed:', err.message);
  }
}
function spendCapped() {
  return usage.spendUsd >= SPEND_CAP_USD;
}
function hourlyBrakeHit() {
  const cutoff = Date.now() - 3600e3;
  while (recentPaidCalls.length && recentPaidCalls[0] < cutoff) recentPaidCalls.shift();
  return recentPaidCalls.length >= MAX_PAID_CALLS_PER_HOUR;
}
function recordPaidCall(costUsd) {
  usage.calls += 1;
  usage.spendUsd = Math.round((usage.spendUsd + costUsd) * 1e6) / 1e6;
  usage.updatedAt = new Date().toISOString();
  recentPaidCalls.push(Date.now());
  saveUsage();
}

app.use(express.json({ limit: '25mb' })); // voice notes arrive as base64
app.use(express.static(__dirname));

// ---------------------------------------------------------------------------
// Sample field jobs. Real deployments would pull these from a CMMS.
// ---------------------------------------------------------------------------
const JOBS = [
  {
    id: 'tower',
    name: 'Telecom tower visit',
    asset: 'Tower shelter and battery bank',
    site: 'BLR-0142, Whitefield, Bengaluru',
    note: 'Reached site 10:40. Battery bank 2 has a swollen cell and a bit of smell. DG fuel looks low, around 20 percent. AC is not cooling the shelter. Sector B antenna cable clamp is loose. Earthing strip near the gate is corroded, took photo.',
    readings: [
      { key: 'vbat', label: 'Battery bank voltage', unit: 'V', min: 46, max: 54 },
      { key: 'fuel', label: 'DG fuel level', unit: '%', min: 30 },
      { key: 'temp', label: 'Shelter temperature', unit: 'C', max: 35 },
    ],
    values: { vbat: '45.2', fuel: '20', temp: '38' },
  },
  {
    id: 'pump',
    name: 'Industrial pump check',
    asset: 'Cooling water pump P-204',
    site: 'Plant 2, Pump house',
    note: 'Pump P-204 running loud with a grinding sound at the drive end. Small leak at the mechanical seal, drip every few seconds. Coupling guard is missing one bolt. Photo taken of the seal.',
    readings: [
      { key: 'vib', label: 'Vibration', unit: 'mm/s', max: 7.1 },
      { key: 'btemp', label: 'Bearing temperature', unit: 'C', max: 80 },
      { key: 'pres', label: 'Discharge pressure', unit: 'bar', min: 4.5 },
    ],
    values: { vib: '9.4', btemp: '86', pres: '4.1' },
  },
];

// ---------------------------------------------------------------------------
// Built-in rules engine: keyword findings + reading threshold checks.
// This is the offline fallback and the no-key default.
// ---------------------------------------------------------------------------
const RULES = [
  { re: /swollen|bulg|smell|leak(ing)? acid/i, title: 'Battery cell swollen, possible failure', priority: 'High', parts: ['Replacement battery cell or module'], action: 'Isolate the affected battery bank and replace the swollen cell or module.' },
  { re: /fuel/i, title: 'Generator fuel low', priority: 'Medium', parts: ['Diesel refill'], action: 'Schedule a refill and confirm the level on the gauge.' },
  { re: /(ac|air condition\w*) .*(not cooling|fail|down)|not cooling/i, title: 'Shelter cooling not working', priority: 'Medium', parts: ['AC service kit', 'Refrigerant (if low)'], action: 'Service the AC unit and recheck shelter temperature.' },
  { re: /clamp|loose/i, title: 'Loose fitting found', priority: 'Low', parts: ['Replacement clamp or bolt'], action: 'Tighten or replace the loose fitting and mark it checked.' },
  { re: /corrod|rust/i, title: 'Corrosion found', priority: 'Medium', parts: ['Anti-corrosion coating', 'Replacement strip (if section is thin)'], action: 'Clean, treat and re-measure. Replace if the section is damaged.' },
  { re: /grind|loud|noise/i, title: 'Abnormal noise from drive end', priority: 'High', parts: ['Bearing set'], action: 'Inspect and replace the drive end bearing. Check alignment.' },
  { re: /seal/i, title: 'Mechanical seal leak', priority: 'High', parts: ['Mechanical seal kit'], action: 'Replace the mechanical seal and check the shaft sleeve.' },
  { re: /guard|missing (a )?bolt/i, title: 'Safety guard incomplete', priority: 'Medium', parts: ['Guard bolt'], action: 'Fit the missing bolt before the equipment runs again.' },
];

// One draft line per matched rule, one per out-of-range reading, one per photo.
function draftWithRules(note, readings, photoCount) {
  const lines = [];
  let id = 1;
  const sentences = String(note || '').split(/(?<=[.!?])\s+/).filter(Boolean);
  const used = new Set();

  for (const sentence of sentences) {
    for (const rule of RULES) {
      if (used.has(rule.title)) continue;
      if (rule.re.test(sentence)) {
        used.add(rule.title);
        lines.push({
          id: id++,
          kind: 'finding',
          title: rule.title,
          detail: 'From note: "' + sentence.trim() + '"',
          priority: rule.priority,
          parts: rule.parts,
          action: rule.action,
        });
      }
    }
  }

  for (const r of readings || []) {
    const value = parseFloat(r.value);
    if (Number.isNaN(value)) continue;
    const overMax = r.max !== undefined && r.max !== null && value > r.max;
    const underMin = r.min !== undefined && r.min !== null && value < r.min;
    if (!overMax && !underMin) continue;
    const bound = overMax ? r.max : r.min;
    const exceed = bound ? Math.abs(value - bound) / Math.abs(bound) : 0;
    lines.push({
      id: id++,
      kind: 'reading',
      title: r.label + ' out of range',
      detail: 'Recorded ' + r.value + ' ' + r.unit + ' (expected ' +
        (r.min !== undefined && r.min !== null ? r.min : '...') + ' to ' +
        (r.max !== undefined && r.max !== null ? r.max : '...') + ' ' + r.unit + ')',
      priority: exceed > 0.15 ? 'High' : 'Medium',
      parts: [],
      action: 'Investigate the cause and re-measure after corrective work.',
    });
  }

  for (let i = 0; i < (photoCount || 0); i++) {
    lines.push({
      id: id++,
      kind: 'photo',
      title: 'Site photo ' + (i + 1) + ' attached',
      detail: 'Photo captured on site. Attach it to the work order for the office team to review.',
      priority: 'Low',
      parts: [],
      action: 'Office reviews the photo and updates the line if more work is needed.',
    });
  }

  return lines;
}

// ---------------------------------------------------------------------------
// OpenAI path (only used when OPENAI_API_KEY is set).
// ---------------------------------------------------------------------------
function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

async function draftWithAI(note, readings, photoCount) {
  const readingsText = (readings || [])
    .map((r) => r.label + ': ' + r.value + ' ' + r.unit +
      ' (expected ' + (r.min ?? '...') + ' to ' + (r.max ?? '...') + ')')
    .join('\n');

  const prompt = [
    'You turn a field technician\'s visit note into draft work-order lines.',
    'Return ONLY a JSON array. Each item: {"title": string, "detail": string,',
    '"priority": "High"|"Medium"|"Low", "parts": string[], "action": string}.',
    'One line per distinct problem. Include out-of-range readings.',
    '',
    'TECHNICIAN NOTE:',
    String(note || ''),
    '',
    'READINGS:',
    readingsText || '(none)',
    '',
    'PHOTOS ATTACHED: ' + (photoCount || 0) + ' (you cannot see them)',
  ].join('\n');

  const { signal, done } = withTimeout(20000);
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + OPENAI_API_KEY,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.2,
        messages: [{ role: 'user', content: prompt }],
        response_format: { type: 'json_object' },
      }),
    });
    if (!res.ok) throw new Error('OpenAI HTTP ' + res.status);
    const data = await res.json();
    const raw = data.choices?.[0]?.message?.content || '[]';
    const parsed = JSON.parse(raw);
    const arr = Array.isArray(parsed) ? parsed : (parsed.lines || []);
    return arr.map((l, i) => ({
      id: i + 1,
      kind: 'finding',
      title: String(l.title || 'Finding ' + (i + 1)),
      detail: String(l.detail || ''),
      priority: ['High', 'Medium', 'Low'].includes(l.priority) ? l.priority : 'Medium',
      parts: Array.isArray(l.parts) ? l.parts.map(String) : [],
      action: String(l.action || ''),
    }));
  } finally {
    done();
  }
}

async function transcribeWithWhisper(audioBase64, mime) {
  const buffer = Buffer.from(audioBase64, 'base64');
  const form = new FormData();
  const ext = (mime || '').includes('mp4') ? 'mp4' : 'webm';
  form.append('file', new Blob([buffer], { type: mime || 'audio/webm' }), 'note.' + ext);
  form.append('model', 'whisper-1');

  const { signal, done } = withTimeout(30000);
  try {
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      signal,
      headers: { Authorization: 'Bearer ' + OPENAI_API_KEY },
      body: form,
    });
    if (!res.ok) throw new Error('OpenAI HTTP ' + res.status);
    const data = await res.json();
    return String(data.text || '');
  } finally {
    done();
  }
}

// ---------------------------------------------------------------------------
// Photo field extraction (camera auto-fill).
// Provider order: Anthropic (Claude vision) -> OpenAI (gpt-4o-mini vision) ->
// labeled demo extraction. The app works with no keys; demo mode returns
// clearly-marked sample values the supervisor edits before drafting.
// ---------------------------------------------------------------------------
const EXTRACT_SYSTEM = [
  'You read a field photo (equipment nameplate, gauge, handwritten note or',
  'whiteboard) and extract values for a maintenance visit form.',
  'Return ONLY a JSON object: {"note": string, "readings": object}.',
  '"note": everything legible in the photo, as a short technician note.',
  '"readings": map each requested key to the value you read, as a string,',
  'or omit the key if it is not visible. Never invent values.',
].join('\n');

function parseExtraction(raw, job) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const m = String(raw).match(/\{[\s\S]*\}/);
    parsed = m ? JSON.parse(m[0]) : {};
  }
  const readings = {};
  for (const r of job.readings) {
    const v = parsed.readings?.[r.key];
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      readings[r.key] = String(v).trim();
    }
  }
  return { note: String(parsed.note || '').trim(), readings };
}

// AWS Signature Version 4 for the Bedrock runtime Converse API.
// Signed in-process so the app needs no AWS SDK dependency.
function awsSignV4({ service, region, host, path, payload, amzdate, datestamp }) {
  const payloadHash = crypto.createHash('sha256').update(payload).digest('hex');
  const headers = {
    'content-type': 'application/json',
    host,
    'x-amz-date': amzdate,
  };
  const canonHeaders = Object.keys(headers).sort().map((k) => k + ':' + headers[k] + '\n').join('');
  const signedHeaders = Object.keys(headers).sort().join(';');
  const canonReq = ['POST', path, '', canonHeaders, signedHeaders, payloadHash].join('\n');
  const scope = datestamp + '/' + region + '/' + service + '/aws4_request';
  const toSign = ['AWS4-HMAC-SHA256', amzdate, scope,
    crypto.createHash('sha256').update(canonReq).digest('hex')].join('\n');
  const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();
  let k = hmac('AWS4' + AWS_SECRET_ACCESS_KEY, datestamp);
  k = hmac(k, region); k = hmac(k, service); k = hmac(k, 'aws4_request');
  const sig = crypto.createHmac('sha256', k).update(toSign).digest('hex');
  return {
    'Content-Type': 'application/json',
    'X-Amz-Date': amzdate,
    Authorization: 'AWS4-HMAC-SHA256 Credential=' + AWS_ACCESS_KEY_ID + '/' + scope +
      ', SignedHeaders=' + signedHeaders + ', Signature=' + sig,
  };
}

// Generic Claude-on-Bedrock Converse call (text + optional image). Returns
// the joined text output and the estimated USD cost for the spend cap.
async function bedrockConverse({ prompt, imageBase64, mime, maxTokens = 1024, temperature = 0.1 }) {
  const host = 'bedrock-runtime.' + AWS_REGION + '.amazonaws.com';
  // SigV4 signs the URI-encoded model id; the request itself goes out with
  // the raw id, exactly like the AWS SDKs do.
  const urlPath = '/model/' + AWS_BEDROCK_MODEL + '/converse';
  const path = '/model/' + encodeURIComponent(AWS_BEDROCK_MODEL) + '/converse';
  const content = [];
  if (imageBase64) {
    const format = (mime || '').includes('png') ? 'png'
      : (mime || '').includes('webp') ? 'webp'
      : (mime || '').includes('gif') ? 'gif' : 'jpeg';
    content.push({ image: { format, source: { bytes: imageBase64 } } });
  }
  content.push({ text: prompt });
  const payload = JSON.stringify({
    messages: [{ role: 'user', content }],
    inferenceConfig: { maxTokens, temperature },
  });
  const now = new Date();
  const amzdate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const datestamp = amzdate.slice(0, 8);
  const headers = awsSignV4({ service: 'bedrock', region: AWS_REGION, host, path, payload, amzdate, datestamp });

  const { signal, done } = withTimeout(30000);
  try {
    const res = await fetch('https://' + host + urlPath, { method: 'POST', signal, headers, body: payload });
    if (!res.ok) throw new Error('Bedrock HTTP ' + res.status + ' ' + (await res.text()).slice(0, 900));
    const data = await res.json();
    const raw = (data.output?.message?.content || []).filter((b) => b.text).map((b) => b.text).join('');
    const inTok = data.usage?.inputTokens;
    const outTok = data.usage?.outputTokens;
    const costUsd = (typeof inTok === 'number' && typeof outTok === 'number')
      ? (inTok * PRICE_IN_PER_MTOK + outTok * PRICE_OUT_PER_MTOK) / 1e6
      : EST_COST_PER_CALL;
    return { raw, costUsd };
  } finally {
    done();
  }
}

async function extractWithBedrock(imageBase64, mime, job) {
  const keysText = job.readings.map((r) => r.key + ' (' + r.label + ', ' + r.unit + ')').join(', ');
  const { raw, costUsd } = await bedrockConverse({
    prompt: EXTRACT_SYSTEM + '\nReading keys to fill: ' + keysText,
    imageBase64,
    mime,
  });
  return { fields: parseExtraction(raw, job), costUsd };
}

async function extractWithClaude(imageBase64, mime, job) {
  const keysText = job.readings.map((r) => r.key + ' (' + r.label + ', ' + r.unit + ')').join(', ');
  const { signal, done } = withTimeout(30000);
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: mime || 'image/jpeg', data: imageBase64 } },
            { type: 'text', text: EXTRACT_SYSTEM + '\nReading keys to fill: ' + keysText },
          ],
        }],
      }),
    });
    if (!res.ok) throw new Error('Anthropic HTTP ' + res.status);
    const data = await res.json();
    const raw = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    return parseExtraction(raw, job);
  } finally {
    done();
  }
}

async function extractWithOpenAI(imageBase64, mime, job) {
  const keysText = job.readings.map((r) => r.key + ' (' + r.label + ', ' + r.unit + ')').join(', ');
  const { signal, done } = withTimeout(30000);
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + OPENAI_API_KEY,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.1,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: EXTRACT_SYSTEM + '\nReading keys to fill: ' + keysText },
            { type: 'image_url', image_url: { url: 'data:' + (mime || 'image/jpeg') + ';base64,' + imageBase64 } },
          ],
        }],
        response_format: { type: 'json_object' },
      }),
    });
    if (!res.ok) throw new Error('OpenAI HTTP ' + res.status);
    const data = await res.json();
    return parseExtraction(data.choices?.[0]?.message?.content || '{}', job);
  } finally {
    done();
  }
}

// No-key path: deterministic sample values, always labeled as demo data so
// nobody mistakes them for a real reading of their photo.
function extractDemo(job) {
  const readings = {};
  for (const r of job.readings) readings[r.key] = job.values[r.key] ?? '';
  return {
    note: 'Sample extraction (demo, no AI key set): nameplate ' + job.asset +
      ' at ' + job.site + '. Values on the right are the sample values for this visit.',
    readings,
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get('/api/config', (req, res) => {
  res.json({
    keySet: AI_KEY_SET,
    provider: BEDROCK_SET ? 'bedrock' : (ANTHROPIC_API_KEY ? 'anthropic' : (OPENAI_API_KEY ? 'openai' : null)),
    providers: {
      bedrock: BEDROCK_SET,
      anthropic: Boolean(ANTHROPIC_API_KEY),
      openai: Boolean(OPENAI_API_KEY),
    },
    capped: BEDROCK_SET && spendCapped(),
    googleClientId: process.env.GOOGLE_CLIENT_ID || null,
  });
});

// Public, key-free view of the spend counter so the owner (and judges) can
// see exactly where the demo cap stands.
app.get('/api/usage', (req, res) => {
  res.json({
    provider: BEDROCK_SET ? 'bedrock' : null,
    spendUsd: usage.spendUsd,
    calls: usage.calls,
    capUsd: SPEND_CAP_USD,
    capped: BEDROCK_SET && spendCapped(),
    updatedAt: usage.updatedAt,
  });
});

app.get('/api/jobs', (req, res) => {
  res.json({ jobs: JOBS });
});

app.post('/api/draft', async (req, res) => {
  const { note, readings, photoCount } = req.body || {};
  if (OPENAI_API_KEY) {
    try {
      const lines = await draftWithAI(note, readings, photoCount || 0);
      if (lines.length) return res.json({ engine: 'openai', keySet: true, lines });
    } catch (err) {
      console.warn('OpenAI draft failed, using rules engine:', err.message);
      return res.json({
        engine: 'rules',
        keySet: true,
        fallback: 'OpenAI call failed (' + err.message + '); used built-in rules.',
        lines: draftWithRules(note, readings, photoCount || 0),
      });
    }
  }
  res.json({ engine: 'rules', keySet: false, lines: draftWithRules(note, readings, photoCount || 0) });
});

app.post('/api/extract', async (req, res) => {
  const { image, mime, jobId } = req.body || {};
  if (!image) return res.status(400).json({ error: 'Missing image payload.' });
  const job = JOBS.find((j) => j.id === jobId) || JOBS[0];

  if (BEDROCK_SET && spendCapped()) {
    return res.json({
      engine: 'demo', keySet: true, capped: true,
      fallback: 'Demo spend cap of $' + SPEND_CAP_USD + ' reached (est. $' +
        usage.spendUsd.toFixed(4) + ' spent); showing labeled sample values.',
      fields: extractDemo(job),
    });
  }
  if (BEDROCK_SET && hourlyBrakeHit()) {
    return res.json({
      engine: 'demo', keySet: true, rateLimited: true,
      fallback: 'AI photo reading paused: more than ' + MAX_PAID_CALLS_PER_HOUR +
        ' calls in the last hour (abuse brake on the public demo); showing labeled sample values.',
      fields: extractDemo(job),
    });
  }
  if (BEDROCK_SET) {
    try {
      const { fields, costUsd } = await extractWithBedrock(image, mime, job);
      recordPaidCall(costUsd);
      return res.json({ engine: 'bedrock', keySet: true, fields });
    } catch (err) {
      console.warn('Bedrock extraction failed:', err.message);
      if (!ANTHROPIC_API_KEY && !OPENAI_API_KEY) {
        return res.json({
          engine: 'demo', keySet: true,
          fallback: 'Bedrock call failed (' + err.message + '); showing labeled sample values.',
          fields: extractDemo(job),
        });
      }
    }
  }
  if (ANTHROPIC_API_KEY) {
    try {
      const fields = await extractWithClaude(image, mime, job);
      return res.json({ engine: 'anthropic', keySet: true, fields });
    } catch (err) {
      console.warn('Claude extraction failed:', err.message);
      if (!OPENAI_API_KEY) {
        return res.json({
          engine: 'demo', keySet: true,
          fallback: 'Claude call failed (' + err.message + '); showing labeled sample values.',
          fields: extractDemo(job),
        });
      }
    }
  }
  if (OPENAI_API_KEY) {
    try {
      const fields = await extractWithOpenAI(image, mime, job);
      return res.json({ engine: 'openai', keySet: true, fields });
    } catch (err) {
      console.warn('OpenAI extraction failed:', err.message);
      return res.json({
        engine: 'demo', keySet: true,
        fallback: 'OpenAI call failed (' + err.message + '); showing labeled sample values.',
        fields: extractDemo(job),
      });
    }
  }
  res.json({ engine: 'demo', keySet: false, fields: extractDemo(job) });
});

app.post('/api/transcribe', async (req, res) => {
  if (!OPENAI_API_KEY) {
    return res.status(501).json({
      error: 'Voice transcription needs OPENAI_API_KEY, which is not set.',
      keySet: false,
    });
  }
  const { audio, mime } = req.body || {};
  if (!audio) return res.status(400).json({ error: 'Missing audio payload.' });
  try {
    const text = await transcribeWithWhisper(audio, mime);
    res.json({ keySet: true, text });
  } catch (err) {
    res.status(502).json({ error: 'Transcription failed: ' + err.message, keySet: true });
  }
});

const coreExports = {
  app,
  spendCapped,
  hourlyBrakeHit,
  recordPaidCall,
  bedrockConverse,
  usage,
  SPEND_CAP_USD,
  MAX_PAID_CALLS_PER_HOUR,
  BEDROCK_SET,
  USAGE_FILE,
};
module.exports = coreExports;

// Enterprise task-to-execution workflow (auth, tasks, orange inspection,
// Ask-IVA chat, review). Attaches its routes to the same app.
require('./enterprise')(coreExports);

if (require.main === module) {
  app.listen(PORT, () => {
    console.log('IVA prototype listening on http://localhost:' + PORT);
    if (AI_KEY_SET) {
      console.log('AI keys detected: ' +
        [BEDROCK_SET && 'Claude on AWS Bedrock (photo extraction, ' + AWS_REGION + ')',
          ANTHROPIC_API_KEY && 'Claude (photo extraction)',
          OPENAI_API_KEY && 'OpenAI (drafting, voice, photo extraction)']
          .filter(Boolean).join(' + ') + '.');
    } else {
      console.log('No AI keys set: rules engine for drafting, demo values for photo extraction, voice transcription disabled.');
    }
  });
          }
