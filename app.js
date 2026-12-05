/* IVA prototype frontend.
 * Flow: pick visit -> capture note/readings/photos -> draft lines ->
 * human approves or rejects each line -> finalize work order.
 * All AI calls go through the backend; without a key the backend answers
 * with its built-in rules engine and we say so in the UI. */

const state = {
  jobs: [],
  job: null,
  keySet: false,
  provider: null,
  photos: [],        // { name, dataUrl }
  camPhoto: null,    // { name, dataUrl } - photo used for field extraction
  lines: [],         // draft lines + per-line decision
  recorder: null,
  recording: false,
  live: { active: false, stream: null, recog: null, timer: null, analyzing: false },
};

const $ = (sel) => document.querySelector(sel);

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function boot() {
  const [config, jobsRes] = await Promise.all([
    fetch('/api/config').then((r) => r.json()),
    fetch('/api/jobs').then((r) => r.json()),
  ]);
  state.keySet = config.keySet;
  state.provider = config.provider || null;
  state.jobs = jobsRes.jobs;

  const badge = $('#engineBadge');
  if (state.keySet) {
    const names = [];
    if (config.providers?.bedrock) names.push('Claude on Bedrock');
    if (config.providers?.anthropic) names.push('Claude');
    if (config.providers?.openai) names.push('OpenAI');
    badge.textContent = 'AI: ' + names.join(' + ');
    badge.className = 'badge badge-ok';
  } else {
    badge.textContent = 'AI key not set - built-in rules';
    badge.className = 'badge badge-warn';
    $('#voiceHint').hidden = false;
    $('#photoHint').hidden = false;
    $('#camHint').hidden = false;
    $('#liveHint').hidden = false;
  }

  renderJobPicker();
  selectJob(state.jobs[0].id);
  wireEvents();
}

// ---------------------------------------------------------------------------
// Step 1: visit picker
// ---------------------------------------------------------------------------
function renderJobPicker() {
  const picker = $('#jobPicker');
  picker.innerHTML = '';
  for (const job of state.jobs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'job-option';
    btn.dataset.jobId = job.id;
    btn.innerHTML = '<strong>' + esc(job.name) + '</strong><span>' + esc(job.asset) + '</span>';
    btn.addEventListener('click', () => selectJob(job.id));
    picker.appendChild(btn);
  }
}

function selectJob(jobId) {
  if (state.live.active) stopLive();
  state.job = state.jobs.find((j) => j.id === jobId);
  state.lines = [];
  state.camPhoto = null;
  renderCamPhoto();
  $('#extractBtn').disabled = true;
  $('#camStatus').textContent = '';
  $('#draftCard').hidden = true;
  $('#finalCard').hidden = true;
  $('#workOrder').hidden = true;
  $('#copyBtn').hidden = true;

  document.querySelectorAll('.job-option').forEach((el) => {
    el.classList.toggle('selected', el.dataset.jobId === jobId);
  });

  $('#jobMeta').innerHTML =
    '<div><span class="muted">Asset</span> ' + esc(state.job.asset) + '</div>' +
    '<div><span class="muted">Site</span> ' + esc(state.job.site) + '</div>';

  $('#noteInput').value = state.job.note;
  renderReadings();
}

// ---------------------------------------------------------------------------
// Step 2: capture (note, voice, readings, photos)
// ---------------------------------------------------------------------------
function renderReadings() {
  const box = $('#readings');
  box.innerHTML = '';
  for (const r of state.job.readings) {
    const row = document.createElement('div');
    row.className = 'reading-row';
    row.innerHTML =
      '<label>' + esc(r.label) + ' <span class="muted">(' +
      (r.min ?? '...') + ' to ' + (r.max ?? '...') + ' ' + esc(r.unit) + ')</span></label>' +
      '<input type="number" step="any" data-key="' + esc(r.key) + '" value="' +
      esc(state.job.values[r.key] ?? '') + '" />' +
      '<span class="unit">' + esc(r.unit) + '</span>';
    box.appendChild(row);
  }
}

function currentReadings() {
  return state.job.readings.map((r) => ({
    ...r,
    value: document.querySelector('input[data-key="' + r.key + '"]').value,
  }));
}

function wireEvents() {
  $('#draftBtn').addEventListener('click', generateDraft);
  $('#finalBtn').addEventListener('click', finalize);
  $('#copyBtn').addEventListener('click', copyWorkOrder);
  $('#micBtn').addEventListener('click', toggleRecording);
  $('#photoInput').addEventListener('change', onPhotos);
  $('#camInput').addEventListener('change', onCamPhoto);
  $('#extractBtn').addEventListener('click', extractFields);
  $('#liveBtn').addEventListener('click', toggleLive);
  $('#snapBtn').addEventListener('click', analyzeLiveFrame);
}

// ---------------------------------------------------------------------------
// Camera auto-fill: one photo in, form fields out.
// On a phone the input opens the camera directly (capture="environment").
// ---------------------------------------------------------------------------
function onCamPhoto(event) {
  const file = (event.target.files || [])[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    state.camPhoto = { name: file.name, dataUrl: reader.result };
    state.photos.push(state.camPhoto);
    renderPhotos();
    renderCamPhoto();
    $('#extractBtn').disabled = false;
    $('#camStatus').textContent = 'Photo ready. Tap "Fill fields from photo".';
  };
  reader.readAsDataURL(file);
  event.target.value = '';
}

function renderCamPhoto() {
  const box = $('#camPreview');
  box.innerHTML = '';
  if (!state.camPhoto) return;
  const wrap = document.createElement('div');
  wrap.className = 'thumb';
  wrap.innerHTML = '<img src="' + state.camPhoto.dataUrl + '" alt="camera photo" />';
  box.appendChild(wrap);
}

async function extractFields() {
  if (!state.camPhoto) return;
  const btn = $('#extractBtn');
  btn.disabled = true;
  btn.textContent = 'Reading photo...';
  $('#camStatus').textContent = '';
  try {
    const res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: state.job.id,
        image: String(state.camPhoto.dataUrl).split(',')[1],
        mime: state.camPhoto.dataUrl.slice(5).split(';')[0],
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      $('#camStatus').textContent = data.error || 'Extraction unavailable.';
      return;
    }
    const fields = data.fields || {};
    if (fields.note) {
      const note = $('#noteInput');
      note.value = (note.value.trim() + ' ' + fields.note).trim();
    }
    let filled = 0;
    for (const [key, value] of Object.entries(fields.readings || {})) {
      const input = document.querySelector('input[data-key="' + key + '"]');
      if (input && value !== '') { input.value = value; filled++; }
    }
    const source = data.engine === 'bedrock' ? 'Claude on AWS Bedrock' :
      data.engine === 'anthropic' ? 'Claude' :
      data.engine === 'openai' ? 'OpenAI' : null;
    if (source) {
      $('#camStatus').textContent = 'Filled by ' + source + ' from your photo' +
        (filled ? ' (' + filled + ' readings)' : '') + '. Review everything before drafting.' +
        (data.fallback ? ' ' + data.fallback : '');
    } else {
      $('#camStatus').textContent = (data.fallback ? data.fallback + ' ' : '') +
        'Demo mode: sample values filled (AI key not set). Edit them before drafting.';
    }
  } catch (err) {
    $('#camStatus').textContent = 'Extraction failed: ' + err.message;
  } finally {
    btn.disabled = !state.camPhoto;
    btn.textContent = 'Fill fields from photo';
  }
}

async function toggleRecording() {
  if (state.recording) {
    state.recorder.stop();
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    $('#micStatus').textContent = 'Microphone not available in this browser.';
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const recorder = new MediaRecorder(stream);
    const chunks = [];
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      state.recording = false;
      $('#micBtn').textContent = 'Record voice note';
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      $('#micStatus').textContent = 'Transcribing...';
      try {
        const base64 = await blobToBase64(blob);
        const res = await fetch('/api/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ audio: base64, mime: blob.type }),
        });
        const data = await res.json();
        if (!res.ok) {
          $('#micStatus').textContent = data.error || 'Transcription unavailable.';
          return;
        }
        const note = $('#noteInput');
        note.value = (note.value.trim() + ' ' + data.text).trim();
        $('#micStatus').textContent = 'Voice note added to the note above.';
      } catch (err) {
        $('#micStatus').textContent = 'Transcription failed: ' + err.message;
      }
    };
    state.recorder = recorder;
    state.recording = true;
    recorder.start();
    $('#micBtn').textContent = 'Stop recording';
    $('#micStatus').textContent = 'Recording...';
  } catch (err) {
    $('#micStatus').textContent = 'Microphone error: ' + err.message;
  }
}

function onPhotos(event) {
  const files = Array.from(event.target.files || []);
  for (const file of files) {
    const reader = new FileReader();
    reader.onload = () => {
      state.photos.push({ name: file.name, dataUrl: reader.result });
      renderPhotos();
    };
    reader.readAsDataURL(file);
  }
  event.target.value = '';
}

function renderPhotos() {
  const box = $('#photoPreview');
  box.innerHTML = '';
  state.photos.forEach((p, i) => {
    const wrap = document.createElement('div');
    wrap.className = 'thumb';
    wrap.innerHTML = '<img src="' + p.dataUrl + '" alt="' + esc(p.name) + '" />' +
      '<button type="button" title="Remove">&times;</button>';
    wrap.querySelector('button').addEventListener('click', () => {
      state.photos.splice(i, 1);
      renderPhotos();
    });
    box.appendChild(wrap);
  });
}

// ---------------------------------------------------------------------------
// Live assist: continuous camera frames + browser speech transcription.
// Frames go through the same /api/extract route as the single-photo flow;
// voice uses the browser's SpeechRecognition service (no IVA key involved).
// ---------------------------------------------------------------------------
const FRAME_MS = 12000;

async function toggleLive() {
  if (state.live.active) stopLive();
  else await startLive();
}

async function startLive() {
  if (!navigator.mediaDevices?.getUserMedia) {
    $('#liveStatus').textContent = 'Camera not available in this browser.';
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: true,
    });
    state.live.stream = stream;
    state.live.active = true;
    $('#liveVideo').srcObject = stream;
    $('#livePanel').hidden = false;
    $('#liveBtn').textContent = 'Stop live assist';
    $('#liveStatus').textContent = 'Live. Speak the note; frames are analyzed as you work.';
    startSpeech();
    state.live.timer = setInterval(analyzeLiveFrame, FRAME_MS);
    logLive('Live assist started. A frame is analyzed every ' + FRAME_MS / 1000 + 's, or tap "Analyze this frame now".');
    setTimeout(analyzeLiveFrame, 2000);
  } catch (err) {
    $('#liveStatus').textContent = 'Camera/mic error: ' + err.message;
  }
}

function startSpeech() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    logLive('Voice transcription is not supported in this browser. Frames are still analyzed; type the note instead.');
    return;
  }
  const rec = new SR();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = 'en-IN';
  rec.onresult = (e) => {
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) {
        const text = e.results[i][0].transcript.trim();
        if (text) {
          appendNote(text);
          logLive('Heard: "' + text + '"');
        }
      }
    }
  };
  rec.onerror = (e) => {
    if (!e.error || e.error === 'no-speech') return;
    if (e.error === 'audio-capture' || e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'network') {
      // Mic/speech service unusable: stop retrying and say so once.
      state.live.recogDead = true;
      logLive('Voice transcription unavailable here (' + e.error + '). Frames are still analyzed; type the note instead.');
      return;
    }
    logLive('Voice transcription paused: ' + e.error);
  };
  rec.onend = () => {
    if (state.live.active && !state.live.recogDead) { try { rec.start(); } catch { /* already running */ } }
  };
  try {
    rec.start();
    state.live.recog = rec;
    logLive('Listening via the browser speech service. Describe the visit.');
  } catch { /* start raced; onend will retry */ }
}

async function analyzeLiveFrame() {
  if (!state.live.active || state.live.analyzing) return;
  const video = $('#liveVideo');
  if (!video.videoWidth) return;
  state.live.analyzing = true;
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 640 / video.videoWidth);
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
    const res = await fetch('/api/extract', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: state.job.id,
        image: dataUrl.split(',')[1],
        mime: 'image/jpeg',
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      logLive('Frame analysis unavailable: ' + (data.error || res.status));
      return;
    }
    const fields = data.fields || {};
    let filled = 0;
    for (const [key, value] of Object.entries(fields.readings || {})) {
      const input = document.querySelector('input[data-key="' + key + '"]');
      if (input && value !== '' && input.value !== String(value)) { input.value = value; filled++; }
    }
    if (fields.note && !$('#noteInput').value.includes(fields.note)) appendNote(fields.note);
    state.photos.push({ name: 'live-frame-' + new Date().toISOString().slice(11, 19) + '.jpg', dataUrl });
    if (state.photos.length > 6) state.photos.shift();
    renderPhotos();
    const src = data.engine === 'bedrock' ? 'Claude on Bedrock' :
      data.engine === 'anthropic' ? 'Claude' :
      data.engine === 'openai' ? 'OpenAI' : 'demo mode (AI key not set - sample values)';
    logLive('Frame analyzed by ' + src +
      (filled ? ': updated ' + filled + ' reading' + (filled > 1 ? 's' : '') : ': no reading changes') + '.');
  } catch (err) {
    logLive('Frame analysis failed: ' + err.message);
  } finally {
    state.live.analyzing = false;
  }
}

function stopLive() {
  state.live.active = false;
  clearInterval(state.live.timer);
  if (state.live.recog) { try { state.live.recog.stop(); } catch { /* not running */ } }
  if (state.live.stream) state.live.stream.getTracks().forEach((t) => t.stop());
  $('#liveVideo').srcObject = null;
  $('#liveBtn').textContent = 'Start live assist';
  $('#liveStatus').textContent = 'Stopped. Review the note and readings above before drafting.';
  logLive('Live assist stopped.');
}

function appendNote(text) {
  const note = $('#noteInput');
  note.value = (note.value.trim() + ' ' + text).trim();
}

function logLive(msg) {
  const feed = $('#liveFeed');
  if (feed.firstChild && feed.firstChild.textContent.endsWith('  ' + msg)) return; // dedupe repeats
  const line = document.createElement('div');
  line.className = 'live-line';
  line.textContent = new Date().toLocaleTimeString() + '  ' + msg;
  feed.prepend(line);
  while (feed.children.length > 30) feed.lastChild.remove();
}

// ---------------------------------------------------------------------------
// Step 3: draft lines + human approval
// ---------------------------------------------------------------------------
async function generateDraft() {
  const btn = $('#draftBtn');
  btn.disabled = true;
  btn.textContent = 'Drafting...';
  try {
    const res = await fetch('/api/draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: state.job.id,
        note: $('#noteInput').value,
        readings: currentReadings(),
        photoCount: state.photos.length,
      }),
    });
    const data = await res.json();
    state.lines = data.lines.map((l) => ({ ...l, decision: 'pending' }));

    $('#engineNote').textContent = data.engine === 'openai'
      ? 'Drafted by OpenAI. Every line still needs a human decision.'
      : (data.fallback ||
        'Drafted by the built-in rules engine (AI key not set). Every line still needs a human decision.');

    renderLines();
    $('#draftCard').hidden = false;
    $('#finalCard').hidden = false;
    $('#workOrder').hidden = true;
    $('#copyBtn').hidden = true;
    $('#draftCard').scrollIntoView({ behavior: 'smooth' });
  } catch (err) {
    $('#engineNote').textContent = 'Draft failed: ' + err.message;
    $('#draftCard').hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Generate draft lines';
  }
}

function renderLines() {
  const box = $('#lines');
  box.innerHTML = '';
  if (!state.lines.length) {
    box.innerHTML = '<p class="muted">No findings in this note. Add detail and try again.</p>';
    return;
  }
  for (const line of state.lines) {
    const card = document.createElement('div');
    card.className = 'line line-' + line.decision;
    card.innerHTML =
      '<div class="line-head">' +
        '<span class="kind kind-' + esc(line.kind) + '">' + esc(line.kind) + '</span>' +
        '<strong>' + esc(line.title) + '</strong>' +
        '<select data-role="priority">' +
          ['High', 'Medium', 'Low'].map((p) =>
            '<option' + (p === line.priority ? ' selected' : '') + '>' + p + '</option>').join('') +
        '</select>' +
      '</div>' +
      '<p class="line-detail">' + esc(line.detail) + '</p>' +
      (line.action ? '<p class="line-action"><span class="muted">Action:</span> ' + esc(line.action) + '</p>' : '') +
      (line.parts && line.parts.length
        ? '<p class="line-parts"><span class="muted">Parts:</span> ' + line.parts.map(esc).join(', ') + '</p>'
        : '') +
      '<div class="line-buttons">' +
        '<button type="button" class="btn btn-approve" data-role="approve">Approve</button>' +
        '<button type="button" class="btn btn-reject" data-role="reject">Reject</button>' +
        '<span class="decision">' + line.decision + '</span>' +
      '</div>';

    card.querySelector('[data-role="approve"]').addEventListener('click', () => decide(line, 'approved'));
    card.querySelector('[data-role="reject"]').addEventListener('click', () => decide(line, 'rejected'));
    card.querySelector('[data-role="priority"]').addEventListener('change', (e) => {
      line.priority = e.target.value;
    });
    box.appendChild(card);
  }
  updatePending();
}

function decide(line, decision) {
  line.decision = line.decision === decision ? 'pending' : decision;
  renderLines();
}

function updatePending() {
  const pending = state.lines.filter((l) => l.decision === 'pending').length;
  $('#pendingWarn').hidden = pending === 0;
  $('#finalBtn').disabled = pending > 0 || state.lines.length === 0;
}

// ---------------------------------------------------------------------------
// Step 4: finalize
// ---------------------------------------------------------------------------
function finalize() {
  if (state.lines.some((l) => l.decision === 'pending') || state.lines.length === 0) return;
  const approved = state.lines.filter((l) => l.decision === 'approved');
  const rejected = state.lines.filter((l) => l.decision === 'rejected');
  const today = new Date().toISOString().slice(0, 10);

  const text = [
    'WORK ORDER - ' + state.job.name,
    'Date: ' + today,
    'Site: ' + state.job.site,
    'Asset: ' + state.job.asset,
    '',
    'Approved work (' + approved.length + '):',
    ...approved.map((l, i) =>
      (i + 1) + '. [' + l.priority + '] ' + l.title + '\n' +
      '   Action: ' + (l.action || '-') +
      (l.parts && l.parts.length ? '\n   Parts: ' + l.parts.join(', ') : '')),
    '',
    'Rejected by supervisor (' + rejected.length + '):',
    ...rejected.map((l) => '- ' + l.title),
    '',
    'Readings recorded:',
    ...currentReadings().map((r) => '- ' + r.label + ': ' + r.value + ' ' + r.unit),
    '',
    'Photos attached: ' + state.photos.length,
    '',
    'Drafted by IVA, approved by a human supervisor. AI Humane Technologies.',
  ].join('\n');

  const pre = $('#workOrder');
  pre.textContent = text;
  pre.hidden = false;
  $('#copyBtn').hidden = false;
  pre.scrollIntoView({ behavior: 'smooth' });
}

async function copyWorkOrder() {
  try {
    await navigator.clipboard.writeText($('#workOrder').textContent);
    $('#copyStatus').textContent = 'Copied.';
  } catch {
    $('#copyStatus').textContent = 'Copy failed - select the text manually.';
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

boot().catch((err) => {
  document.body.insertAdjacentHTML('afterbegin',
    '<p class="hint warn" style="padding:12px">Failed to start: ' + esc(err.message) + '</p>');
});
