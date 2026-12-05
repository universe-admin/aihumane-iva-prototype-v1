// IVA - Enterprise task-to-execution workflow.
// Attaches supervisor/engineer task orchestration, Google sign-in, AI orange
// inspection and Ask-IVA chat to the existing Express app. Reuses the core
// Bedrock converse helper and the $10 spend cap from server.js.
//
// Auth: Google Sign-In (ID token, verified against Google) when
// GOOGLE_CLIENT_ID is set, plus a clearly labeled demo sign-in so the flow is
// demonstrable before the OAuth client exists. Sessions are HMAC-signed
// httpOnly cookies. Roles: SUPERVISOR_EMAILS (comma-separated env) are
// supervisors; everyone else is an engineer. Demo sign-in picks a role.
//
// No secrets in this file. Task data persists in a JSON file next to the
// usage counter (the /data volume on the server).

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = function enterprise(core) {
  const {
    app,
    spendCapped,
    hourlyBrakeHit,
    recordPaidCall,
    bedrockConverse,
    BEDROCK_SET,
    SPEND_CAP_USD,
    MAX_PAID_CALLS_PER_HOUR,
    USAGE_FILE,
  } = core;

  const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
  const SUPERVISOR_EMAILS = (process.env.SUPERVISOR_EMAILS ||
    'shivashish@aihumane.in,shivashishsarvr@gmail.com')
    .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  if (!process.env.SESSION_SECRET) {
    console.warn('SESSION_SECRET not set: sessions reset on every restart. Set it in the server env file.');
  }
  const TASKS_FILE = process.env.TASKS_FILE || path.join(path.dirname(USAGE_FILE), 'tasks.json');
  const COOKIE = 'iva_sess';
  const SESSION_TTL_MS = 12 * 3600e3;

  // -------------------------------------------------------------------------
  // Sessions (HMAC-signed cookie, no dependency)
  // -------------------------------------------------------------------------
  function sign(payload) {
    return crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  }
  function makeSessionToken(data) {
    const body = Buffer.from(JSON.stringify(data)).toString('base64url');
    return body + '.' + sign(body);
  }
  function readSessionHmac(req) {
    const header = req.headers.cookie || '';
    const pair = header.split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
    if (!pair) return null;
    const token = pair.slice(COOKIE.length + 1);
    const dot = token.lastIndexOf('.');
    if (dot < 0) return null;
    const body = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = sign(body);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url').toString());
      if (!data.exp || data.exp < Date.now()) return null;
      return data;
    } catch {
      return null;
    }
  }
  async function setSession(res, data) {
    const payload = { ...data, exp: Date.now() + SESSION_TTL_MS };
    if (redisClient) {
      // Session lives in Redis (TTL-bounded); the cookie is just the key.
      const token = crypto.randomBytes(24).toString('base64url');
      try {
        await redisClient.set('sess:' + token, JSON.stringify(payload), { EX: SESSION_TTL_MS / 1000 });
        res.setHeader('Set-Cookie',
          COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=' + (SESSION_TTL_MS / 1000));
        return;
      } catch (err) {
        console.warn('redis session write failed, falling back to signed cookie:', err.message);
      }
    }
    const token = makeSessionToken(payload);
    res.setHeader('Set-Cookie',
      COOKIE + '=' + token + '; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=' + (SESSION_TTL_MS / 1000));
  }

  async function readSession(req) {
    const header = req.headers.cookie || '';
    const pair = header.split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
    if (redisClient && pair) {
      const token = pair.slice(COOKIE.length + 1);
      try {
        const raw = await redisClient.get('sess:' + token);
        if (raw) {
          const data = JSON.parse(raw);
          if (data.exp && data.exp >= Date.now()) return data;
        }
        return null;
      } catch (err) {
        console.warn('redis session read failed, falling back to signed cookie:', err.message);
      }
    }
    return readSessionHmac(req);
  }
  async function clearSession(req, res) {
    if (redisClient) {
      const header = req.headers.cookie || '';
      const pair = header.split(';').map((c) => c.trim()).find((c) => c.startsWith(COOKIE + '='));
      if (pair) { try { await redisClient.del('sess:' + pair.slice(COOKIE.length + 1)); } catch { /* best effort */ } }
    }
    res.setHeader('Set-Cookie', COOKIE + '=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0');
  }
  function roleFor(email) {
    return SUPERVISOR_EMAILS.includes(String(email || '').toLowerCase()) ? 'supervisor' : 'engineer';
  }
  async function requireAuth(req, res, next) {
    const sess = await readSession(req);
    if (!sess) return res.status(401).json({ error: 'Sign in required.' });
    req.session = sess;
    next();
  }
  function requireRole(role) {
    return (req, res, next) => {
      if (req.session.role !== role) {
        return res.status(403).json({ error: 'This action needs the ' + role + ' role.' });
      }
      next();
    };
  }

  // -------------------------------------------------------------------------
  // Task store (JSON file, audited)
  // -------------------------------------------------------------------------
  const STATUSES = ['assigned', 'accepted', 'in_progress', 'submitted', 'approved', 'rejected'];
  let store = { seq: 0, tasks: [] };
  try {
    store = Object.assign(store, JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8')));
  } catch { /* first run */ }
  function saveStore() {
    try {
      fs.writeFileSync(TASKS_FILE, JSON.stringify(store, null, 1));
    } catch (err) {
      console.warn('Task store save failed:', err.message);
    }
    if (pgLive && pgPool) {
      persistTasksPg().catch((err) => console.warn('Postgres persist failed (file copy is current):', err.message));
    }
  }
  function audit(task, actor, action, detail) {
    task.history.push({ ts: new Date().toISOString(), actor, action, detail: detail || '' });
    task.updatedAt = new Date().toISOString();
  }

  // -----------------------------------------------------------------------
  // Optional Postgres + Redis backends (db.js). The app boots instantly on
  // the zero-config file/cookie path; when DATABASE_URL / REDIS_URL are set
  // this connects in the background, migrates existing tasks.json data on
  // first run, then persists tasks + users to Postgres and sessions to
  // Redis. Any failure leaves the file/cookie path live.
  // -----------------------------------------------------------------------
  let pgPool = null, pgLive = false, redisClient = null;

  async function persistTasksPg() {
    const client = await pgPool.connect();
    try {
      await client.query('BEGIN');
      for (const t of store.tasks) {
        await client.query(
          `INSERT INTO tasks (id, ticket_id, title, status, assignee_email, created_by, data, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,now())
           ON CONFLICT (id) DO UPDATE SET ticket_id=$2, title=$3, status=$4,
             assignee_email=$5, created_by=$6, data=$7, updated_at=now()`,
          [t.id, t.ticketId || '', t.title || '', t.status || '', t.assigneeEmail || '', t.createdBy || '', JSON.stringify(t)]);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  function recordUser(sess) {
    if (!pgLive || !pgPool || !sess || sess.demo) return;
    pgPool.query(
      `INSERT INTO users (email, name, role, last_signin_at) VALUES ($1,$2,$3,now())
       ON CONFLICT (email) DO UPDATE SET name=$2, role=$3, last_signin_at=now()`,
      [sess.email, sess.name || sess.email, sess.role || 'engineer'])
      .catch((err) => console.warn('user upsert failed:', err.message));
  }

  require('./db').initBackends().then(async ({ pgPool: p, redisClient: r }) => {
    redisClient = r || null;
    if (!p) return;
    pgPool = p;
    try {
      const { rows } = await p.query('SELECT COUNT(*)::int AS n FROM tasks');
      if (rows[0].n === 0 && store.tasks.length) {
        await persistTasksPg();
        console.log('Migrated ' + store.tasks.length + ' tasks from tasks.json into Postgres.');
      } else if (rows[0].n > 0) {
        const rs = await p.query('SELECT data FROM tasks ORDER BY created_at, id');
        store.tasks = rs.rows.map((x) => x.data);
        store.seq = store.tasks.reduce((mx, t) => Math.max(mx, parseInt(String(t.id).replace(/\D/g, ''), 10) || 0), 0);
        console.log('Loaded ' + store.tasks.length + ' tasks from Postgres.');
      }
      pgLive = true;
      saveStore();
    } catch (err) {
      console.warn('Postgres init failed; staying on the file store:', err.message);
      pgLive = false;
    }
  }).catch((err) => console.warn('Backend init failed:', err.message));
  function publicTask(t) {
    return t; // all fields are safe for the two roles; no secrets stored
  }

  // -------------------------------------------------------------------------
  // Pages (files are also served statically; these give clean URLs)
  // -------------------------------------------------------------------------
  app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'login.html')));
  app.get('/supervisor', (req, res) => res.sendFile(path.join(__dirname, 'supervisor.html')));
  app.get('/engineer', (req, res) => res.sendFile(path.join(__dirname, 'engineer.html')));
  app.get('/flow', (req, res) => res.sendFile(path.join(__dirname, 'flow.html')));
  app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'privacy.html')));
  app.get('/terms', (req, res) => res.sendFile(path.join(__dirname, 'terms.html')));

  // -------------------------------------------------------------------------
  // Auth routes
  // -------------------------------------------------------------------------
  // Two GSI modes land here:
  //  - popup mode: fetch POST of JSON { idToken } -> JSON reply
  //  - redirect mode: Google form-POSTs { credential, g_csrf_token }; the
  //    token is checked against the g_csrf_token cookie (double-submit) and
  //    the reply is a 302 to the role page. Redirect mode also works on
  //    mobile browsers and in-app webviews that block popups.
  app.post('/api/auth/google', express.urlencoded({ extended: false, limit: '100kb' }), async (req, res) => {
    if (!GOOGLE_CLIENT_ID) {
      return res.status(501).json({ error: 'Google sign-in is not configured yet (no GOOGLE_CLIENT_ID). Use the demo sign-in.' });
    }
    const isForm = req.is('application/x-www-form-urlencoded');
    const idToken = isForm ? (req.body || {}).credential : (req.body || {}).idToken;
    if (isForm) {
      const pair = (req.headers.cookie || '').split(';').map((c) => c.trim()).find((c) => c.startsWith('g_csrf_token='));
      const cookieToken = pair ? decodeURIComponent(pair.slice('g_csrf_token='.length)) : '';
      if (!cookieToken || !(req.body || {}).g_csrf_token || cookieToken !== req.body.g_csrf_token) {
        return res.status(403).send('Sign-in check failed. Please go back and try again.');
      }
    }
    if (!idToken) return res.status(400).json({ error: 'Missing idToken.' });
    try {
      const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken));
      if (!r.ok) throw new Error('tokeninfo HTTP ' + r.status);
      const info = await r.json();
      if (info.aud !== GOOGLE_CLIENT_ID) throw new Error('wrong audience');
      if (info.email_verified !== 'true' && info.email_verified !== true) throw new Error('email not verified');
      const email = String(info.email).toLowerCase();
      const sess = { email, name: info.name || email, role: roleFor(email), demo: false };
      await setSession(res, sess);
      recordUser(sess);
      if (isForm) return res.redirect(302, sess.role === 'supervisor' ? '/supervisor' : '/engineer');
      res.json({ ok: true, email: sess.email, name: sess.name, role: sess.role, demo: false });
    } catch (err) {
      if (isForm) return res.redirect(302, '/login?err=' + encodeURIComponent('Google sign-in failed: ' + err.message));
      res.status(401).json({ error: 'Google sign-in failed: ' + err.message });
    }
  });

  // Labeled demo sign-in so the workflow is demonstrable before the OAuth
  // client exists. Marked demo: true in the session and every page banner.
  app.post('/api/auth/demo', async (req, res) => {
    const { role, name } = req.body || {};
    const picked = role === 'supervisor' ? 'supervisor' : 'engineer';
    const display = (String(name || '').trim() || (picked === 'supervisor' ? 'Demo Supervisor' : 'Demo Engineer')).slice(0, 80);
    const email = picked === 'supervisor' ? 'demo-supervisor@iva.demo' : 'demo-engineer@iva.demo';
    await setSession(res, { email, name: display, role: picked, demo: true });
    res.json({ ok: true, email, name: display, role: picked, demo: true });
  });

  app.post('/api/auth/logout', async (req, res) => {
    await clearSession(req, res);
    res.json({ ok: true });
  });

  app.get('/api/me', async (req, res) => {
    const sess = await readSession(req);
    if (!sess) return res.status(401).json({ error: 'Not signed in.' });
    res.json({ ...sess, googleConfigured: Boolean(GOOGLE_CLIENT_ID) });
  });

  // -------------------------------------------------------------------------
  // Integration status (Jira / ServiceNow / Zoho connectors)
  // Demo mode until real credentials are provided as env vars; tasks carry
  // the originating platform label and ticket id either way.
  // -------------------------------------------------------------------------
  app.get('/api/integrations', requireAuth, (req, res) => {
    res.json({
      jira: { configured: Boolean(process.env.JIRA_BASE_URL && process.env.JIRA_EMAIL && process.env.JIRA_API_TOKEN), mode: 'demo' },
      servicenow: { configured: Boolean(process.env.SERVICENOW_INSTANCE && process.env.SERVICENOW_USER && process.env.SERVICENOW_PASSWORD), mode: 'demo' },
      zoho: { configured: Boolean(process.env.ZOHO_CLIENT_ID && process.env.ZOHO_REFRESH_TOKEN), mode: 'demo' },
      note: 'Connectors run in demo mode until credentials are configured on the server. Tasks still carry the platform label and ticket id; status updates are logged in the audit trail.',
    });
  });

  // -------------------------------------------------------------------------
  // Task routes
  // -------------------------------------------------------------------------
  app.get('/api/tasks', requireAuth, (req, res) => {
    const mine = req.session.role === 'supervisor' || (req.session.demo && req.session.role === 'engineer')
      ? store.tasks
      : store.tasks.filter((t) => t.assigneeEmail === req.session.email || t.assigneeEmail === 'demo-engineer@iva.demo');
    res.json({ tasks: [...mine].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(publicTask) });
  });

  app.post('/api/tasks', requireAuth, requireRole('supervisor'), (req, res) => {
    const { title, description, expectedOutcome, priority, assigneeEmail, assigneeName, dueDate, platform, ticketId, attachments } = req.body || {};
    if (!title || !String(title).trim()) return res.status(400).json({ error: 'Task title is required.' });
    if (!assigneeEmail || !String(assigneeEmail).includes('@')) return res.status(400).json({ error: 'Assignee email is required.' });
    const plat = ['iva', 'jira', 'servicenow', 'zoho'].includes(platform) ? platform : 'iva';
    const now = new Date().toISOString();
    const task = {
      id: 't-' + (++store.seq),
      ticketId: String(ticketId || (plat === 'iva' ? 'IVA-' + store.seq : '')).slice(0, 60),
      platform: plat,
      title: String(title).slice(0, 200),
      description: String(description || '').slice(0, 4000),
      expectedOutcome: String(expectedOutcome || '').slice(0, 2000),
      priority: ['Low', 'Medium', 'High', 'Critical'].includes(priority) ? priority : 'Medium',
      assigneeEmail: String(assigneeEmail).toLowerCase().slice(0, 120),
      assigneeName: String(assigneeName || assigneeEmail).slice(0, 120),
      dueDate: String(dueDate || '').slice(0, 20),
      status: 'assigned',
      attachments: Array.isArray(attachments)
        ? attachments.slice(0, 10).map((a) => ({ name: String(a.name || 'reference').slice(0, 120), note: String(a.note || '').slice(0, 300) }))
        : [],
      inspection: { images: [], classification: null, confidence: null, summary: '', detections: [], comments: '', chat: [] },
      submittedAt: null,
      reviewNote: '',
      createdBy: req.session.email,
      createdAt: now,
      updatedAt: now,
      history: [],
    };
    audit(task, req.session.email, 'created', 'Task created from ' + plat + (task.ticketId ? ' ticket ' + task.ticketId : '') + ' and assigned to ' + task.assigneeEmail);
    if (plat !== 'iva') {
      audit(task, 'system', 'ticket-sync', plat + ' connector is in demo mode: ticket creation logged, not sent. Configure credentials to sync.');
    }
    store.tasks.push(task);
    saveStore();
    res.json({ ok: true, task: publicTask(task) });
  });

  function findTask(req, res) {
    const task = store.tasks.find((t) => t.id === req.params.id);
    if (!task) {
      res.status(404).json({ error: 'Task not found.' });
      return null;
    }
    if (req.session.role !== 'supervisor' && !(req.session.demo && req.session.role === 'engineer') && task.assigneeEmail !== req.session.email && task.assigneeEmail !== 'demo-engineer@iva.demo') {
      res.status(403).json({ error: 'This task is assigned to someone else.' });
      return null;
    }
    return task;
  }

  app.post('/api/tasks/:id/accept', requireAuth, (req, res) => {
    const task = findTask(req, res);
    if (!task) return;
    if (task.status !== 'assigned') return res.status(409).json({ error: 'Task is ' + task.status + ', not assigned.' });
    task.status = 'accepted';
    audit(task, req.session.email, 'accepted', 'Engineer accepted the task.');
    saveStore();
    res.json({ ok: true, task: publicTask(task) });
  });

  app.post('/api/tasks/:id/start', requireAuth, (req, res) => {
    const task = findTask(req, res);
    if (!task) return;
    if (!['assigned', 'accepted'].includes(task.status)) {
      return res.status(409).json({ error: 'Task is ' + task.status + ', cannot start.' });
    }
    task.status = 'in_progress';
    audit(task, req.session.email, 'started', 'Engineer started work.');
    saveStore();
    res.json({ ok: true, task: publicTask(task) });
  });

  // -------------------------------------------------------------------------
  // AI visual inspection (orange classification)
  // -------------------------------------------------------------------------
  const INSPECT_PROMPT = [
    'You are a produce-quality inspector. Find every orange in the image.',
    'Return ONLY a JSON object:',
    '{"oranges":[{"box":{"x":0.0,"y":0.0,"w":0.0,"h":0.0},',
    '"classification":"good"|"bad"|"review","confidence":0.0,',
    '"reasons":["short reason"]}],"overall":"good"|"bad"|"review",',
    '"summary":"one or two sentences"}.',
    'box values are fractions of image width/height (0-1) around each orange.',
    'Judge colour, surface condition, visible mould, bruising and physical',
    'damage. Use "review" whenever you are not confident. Never invent',
    'detections: if no orange is visible, return an empty oranges array and',
    'overall "review".',
  ].join('\n');

  function parseInspection(raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const m = String(raw).match(/\{[\s\S]*\}/);
      parsed = m ? JSON.parse(m[0]) : {};
    }
    const okClass = (c) => ['good', 'bad', 'review'].includes(c) ? c : 'review';
    const clamp01 = (n) => Math.max(0, Math.min(1, Number(n) || 0));
    const oranges = (Array.isArray(parsed.oranges) ? parsed.oranges : []).slice(0, 20).map((o) => ({
      box: {
        x: clamp01(o.box?.x), y: clamp01(o.box?.y),
        w: Math.max(0.02, clamp01(o.box?.w)), h: Math.max(0.02, clamp01(o.box?.h)),
      },
      classification: okClass(o.classification),
      confidence: clamp01(o.confidence),
      reasons: (Array.isArray(o.reasons) ? o.reasons : []).slice(0, 5).map((r) => String(r).slice(0, 200)),
    }));
    return {
      oranges,
      overall: okClass(parsed.overall),
      summary: String(parsed.summary || '').slice(0, 500),
    };
  }

  function demoInspection() {
    return {
      oranges: [{
        box: { x: 0.28, y: 0.25, w: 0.44, h: 0.5 },
        classification: 'good',
        confidence: 0.9,
        reasons: ['Sample result (demo, AI unavailable): even colour, no visible mould or bruising'],
      }],
      overall: 'good',
      summary: 'Sample classification (demo, AI unavailable): 1 orange detected, looks good. Real Claude classification resumes when the AI key works.',
      demo: true,
    };
  }

  function capPayload(kind) {
    return {
      engine: 'demo', capped: kind === 'cap', rateLimited: kind === 'brake',
      fallback: kind === 'cap'
        ? 'Demo spend cap of $' + SPEND_CAP_USD + ' reached; AI inspection paused, showing labeled sample result.'
        : 'AI inspection paused: more than ' + MAX_PAID_CALLS_PER_HOUR + ' calls in the last hour (abuse brake); showing labeled sample result.',
      result: demoInspection(),
    };
  }

  // Record any inspection result (real or demo) on the task so the
  // supervisor review and audit trail show it either way.
  function recordInspection(task, email, result, note) {
    task.inspection.detections = result.oranges;
    task.inspection.classification = result.overall;
    task.inspection.confidence = result.oranges.length
      ? Math.round(result.oranges.reduce((s, o) => s + o.confidence, 0) / result.oranges.length * 100) / 100
      : null;
    task.inspection.summary = result.summary;
    audit(task, email, 'inspected', note);
  }

  app.post('/api/tasks/:id/inspect', requireAuth, async (req, res) => {
    const task = findTask(req, res);
    if (!task) return;
    if (!['accepted', 'in_progress'].includes(task.status)) {
      return res.status(409).json({ error: 'Accept or start the task before inspecting.' });
    }
    const { image, mime } = req.body || {};
    if (!image) return res.status(400).json({ error: 'Missing image payload.' });
    if (String(image).length > 3 * 1024 * 1024) return res.status(413).json({ error: 'Image too large (keep captures under about 2 MB).' });
    if (task.status === 'accepted') task.status = 'in_progress';
    const safeMime = /^image\/(jpeg|png|webp|gif)$/.test(String(mime)) ? String(mime) : 'image/jpeg';
    // Keep the last few captures with the task so the supervisor reviews the
    // actual frames the engineer saw. Capped so the JSON store stays small.
    task.inspection.images.push({ at: new Date().toISOString(), by: req.session.email, dataUrl: 'data:' + safeMime + ';base64,' + image });
    task.inspection.images = task.inspection.images.slice(-5);

    if (BEDROCK_SET && spendCapped()) {
      recordInspection(task, req.session.email, demoInspection(), 'Inspection captured (demo fallback: spend cap reached).');
      saveStore();
      return res.json(capPayload('cap'));
    }
    if (BEDROCK_SET && hourlyBrakeHit()) {
      recordInspection(task, req.session.email, demoInspection(), 'Inspection captured (demo fallback: hourly brake).');
      saveStore();
      return res.json(capPayload('brake'));
    }
    if (BEDROCK_SET) {
      try {
        const { raw, costUsd } = await bedrockConverse({ prompt: INSPECT_PROMPT, imageBase64: image, mime, maxTokens: 1500 });
        recordPaidCall(costUsd);
        const result = parseInspection(raw);
        recordInspection(task, req.session.email, result,
          'AI inspection (Claude on Bedrock): ' + result.overall +
          (task.inspection.confidence !== null ? ' at ' + Math.round(task.inspection.confidence * 100) + '% confidence.' : '.'));
        saveStore();
        return res.json({ engine: 'bedrock', result });
      } catch (err) {
        console.warn('Bedrock inspection failed:', err.message);
        recordInspection(task, req.session.email, demoInspection(), 'Inspection captured (demo fallback: Bedrock error ' + err.message.slice(0, 120) + ').');
        saveStore();
        return res.json({ engine: 'demo', fallback: 'Bedrock call failed (' + err.message.slice(0, 200) + '); showing labeled sample result.', result: demoInspection() });
      }
    }
    recordInspection(task, req.session.email, demoInspection(), 'Inspection captured (demo fallback: no AI key).');
    saveStore();
    res.json({ engine: 'demo', result: demoInspection() });
  });

  // -------------------------------------------------------------------------
  // Live assist: continuous VLM analysis of the engineer's camera feed.
  // The client posts a small JPEG frame about every 2.5s; each frame goes
  // through the same Claude inspection as a single capture. Guardrails, each
  // labeled in the response so the UI shows them honestly:
  //   - min 2s between frames per engineer+task (429 otherwise)
  //   - per-hour AI-frame budget per engineer+task (LIVE_MAX_FRAMES_PER_HOUR)
  //   - the shared demo spend cap and hourly call brake from server.js
  // When a guardrail trips (or no AI key), the feed keeps running on clearly
  // labeled sample analysis so the demo never dead-ends.
  // -------------------------------------------------------------------------
  const LIVE_MIN_INTERVAL_MS = 2000;
  const LIVE_MAX_FRAMES_PER_HOUR = parseInt(process.env.LIVE_MAX_FRAMES_PER_HOUR || '120', 10);
  const liveSessions = new Map(); // email|taskId -> { count, lastAt, resetAt }

  function liveBudget(s) {
    return {
      framesThisHour: s ? s.count : 0,
      maxFramesPerHour: LIVE_MAX_FRAMES_PER_HOUR,
      spendCapUsd: SPEND_CAP_USD,
      spendCapped: BEDROCK_SET && spendCapped(),
      hourlyBrake: BEDROCK_SET && hourlyBrakeHit(),
      aiKey: BEDROCK_SET,
    };
  }

  app.post('/api/assist/frame', requireAuth, async (req, res) => {
    const { image, mime, taskId } = req.body || {};
    if (!image) return res.status(400).json({ error: 'Missing image payload.' });
    if (String(image).length > 2 * 1024 * 1024) return res.status(413).json({ error: 'Frame too large (client sends ~640px JPEG).' });
    const safeMime = /^image\/(jpeg|png|webp)$/.test(String(mime)) ? String(mime) : 'image/jpeg';
    const key = req.session.email + '|' + String(taskId || 'free');
    const now = Date.now();
    let s = liveSessions.get(key);
    if (!s || now > s.resetAt) { s = { count: 0, lastAt: 0, resetAt: now + 3600e3 }; liveSessions.set(key, s); }
    if (now - s.lastAt < LIVE_MIN_INTERVAL_MS) {
      return res.status(429).json({ error: 'Frames arriving faster than the 2s live-assist interval.', retryAfterMs: LIVE_MIN_INTERVAL_MS - (now - s.lastAt), budget: liveBudget(s) });
    }
    s.lastAt = now;
    if (s.count >= LIVE_MAX_FRAMES_PER_HOUR) {
      return res.json({ mode: 'demo', reason: 'frame-budget',
        fallback: 'Live-assist hourly frame budget reached (' + LIVE_MAX_FRAMES_PER_HOUR + ' AI frames/hour). Showing labeled sample analysis; the budget resets within the hour.',
        result: demoInspection(), budget: liveBudget(s) });
    }
    if (BEDROCK_SET && spendCapped()) {
      return res.json({ mode: 'demo', reason: 'spend-cap', fallback: 'Demo spend cap of $' + SPEND_CAP_USD + ' reached; live analysis continues as labeled sample analysis.', result: demoInspection(), budget: liveBudget(s) });
    }
    if (BEDROCK_SET && hourlyBrakeHit()) {
      return res.json({ mode: 'demo', reason: 'hourly-brake', fallback: 'Live analysis paused by the hourly call brake (' + MAX_PAID_CALLS_PER_HOUR + ' calls/hour); showing labeled sample analysis until it resets.', result: demoInspection(), budget: liveBudget(s) });
    }
    if (!BEDROCK_SET) {
      return res.json({ mode: 'demo', reason: 'no-key', fallback: 'AI key not configured on this server; the live feed shows labeled sample analysis.', result: demoInspection(), budget: liveBudget(s) });
    }
    try {
      const { raw, costUsd } = await bedrockConverse({ prompt: INSPECT_PROMPT, imageBase64: image, mime: safeMime, maxTokens: 1200 });
      recordPaidCall(costUsd);
      s.count += 1; // count paid AI frames only; sample frames are free
      return res.json({ mode: 'live', result: parseInspection(raw), budget: liveBudget(s) });
    } catch (err) {
      console.warn('Live-assist Bedrock frame failed:', err.message);
      return res.json({ mode: 'demo', reason: 'error', fallback: 'Bedrock call failed (' + err.message.slice(0, 160) + '); live feed shows labeled sample analysis.', result: demoInspection(), budget: liveBudget(s) });
    }
  });

  // -------------------------------------------------------------------------
  // Ask IVA (task-scoped chat, optional image context)
  // -------------------------------------------------------------------------
  app.post('/api/tasks/:id/chat', requireAuth, async (req, res) => {
    const task = findTask(req, res);
    if (!task) return;
    const { message, image, mime } = req.body || {};
    if (!message || !String(message).trim()) return res.status(400).json({ error: 'Missing message.' });
    const question = String(message).slice(0, 1000);

    if (BEDROCK_SET && spendCapped()) return res.json({ engine: 'demo', capped: true, reply: 'AI answers paused: the $' + SPEND_CAP_USD + ' demo spend cap was reached. (Labeled demo reply.)' });
    if (BEDROCK_SET && hourlyBrakeHit()) return res.json({ engine: 'demo', rateLimited: true, reply: 'AI answers paused: too many calls this hour on the public demo. (Labeled demo reply.)' });
    if (BEDROCK_SET) {
      try {
        const prompt = [
          'You are IVA, a field assistant helping engineer ' + (task.assigneeName || '') + ' with task "' + task.title + '".',
          'Task description: ' + (task.description || '(none)'),
          task.inspection.classification ? 'Latest AI inspection result: ' + task.inspection.classification + '. ' + (task.inspection.summary || '') : '',
          'Answer briefly and practically. Engineer asks: ' + question,
        ].filter(Boolean).join('\n');
        const { raw, costUsd } = await bedrockConverse({ prompt, imageBase64: image || undefined, mime, maxTokens: 600 });
        recordPaidCall(costUsd);
        task.inspection.chat.push({ at: new Date().toISOString(), by: req.session.email, q: question, a: raw.slice(0, 2000) });
        audit(task, req.session.email, 'asked-iva', question.slice(0, 120));
        saveStore();
        return res.json({ engine: 'bedrock', reply: raw });
      } catch (err) {
        task.inspection.chat.push({ at: new Date().toISOString(), by: req.session.email, q: question, a: '(demo reply - AI unavailable)' });
        audit(task, req.session.email, 'asked-iva', question.slice(0, 120) + ' [demo fallback: Bedrock error]');
        saveStore();
        return res.json({ engine: 'demo', fallback: 'Bedrock call failed (' + err.message.slice(0, 160) + ').', reply: 'Sample reply (demo, AI unavailable): I could not reach Claude just now. Your question was: "' + question + '". Try again shortly.' });
      }
    }
    task.inspection.chat.push({ at: new Date().toISOString(), by: req.session.email, q: question, a: '(demo reply - no AI key)' });
    audit(task, req.session.email, 'asked-iva', question.slice(0, 120) + ' [demo fallback: no AI key]');
    saveStore();
    res.json({ engine: 'demo', reply: 'Sample reply (demo, no AI key): I would answer "' + question + '" here once Claude is configured.' });
  });

  // -------------------------------------------------------------------------
  // Report submit + supervisor review
  // -------------------------------------------------------------------------
  app.post('/api/tasks/:id/submit', requireAuth, (req, res) => {
    const task = findTask(req, res);
    if (!task) return;
    if (!['accepted', 'in_progress'].includes(task.status)) {
      return res.status(409).json({ error: 'Task is ' + task.status + ', nothing to submit.' });
    }
    if (!task.inspection.images.length) {
      return res.status(400).json({ error: 'Capture at least one inspection image before submitting.' });
    }
    task.inspection.comments = String(req.body?.comments || '').slice(0, 2000);
    task.status = 'submitted';
    task.submittedAt = new Date().toISOString();
    audit(task, req.session.email, 'submitted', 'Inspection report submitted for review.');
    saveStore();
    res.json({ ok: true, task: publicTask(task) });
  });

  app.post('/api/tasks/:id/review', requireAuth, requireRole('supervisor'), (req, res) => {
    const task = store.tasks.find((t) => t.id === req.params.id);
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    if (task.status !== 'submitted') return res.status(409).json({ error: 'Task is ' + task.status + ', not awaiting review.' });
    const { decision, comment } = req.body || {};
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'decision must be approve or reject.' });
    task.status = decision === 'approve' ? 'approved' : 'rejected';
    task.reviewNote = String(comment || '').slice(0, 300);
    audit(task, req.session.email, decision === 'approve' ? 'approved' : 'rejected',
      (comment ? String(comment).slice(0, 300) : 'Supervisor ' + decision + 'd the task.') +
      (task.platform !== 'iva' ? ' ' + task.platform + ' ticket ' + (task.ticketId || '') + ' update logged (connector demo mode).' : ''));
    saveStore();
    res.json({ ok: true, task: publicTask(task) });
  });

  app.get('/api/tasks/:id', requireAuth, (req, res) => {
    const task = findTask(req, res);
    if (!task) return;
    res.json({ task: publicTask(task) });
  });

  console.log('Enterprise workflow routes attached (tasks, auth, orange inspection, Ask-IVA). Google sign-in ' +
    (GOOGLE_CLIENT_ID ? 'configured.' : 'NOT configured - demo sign-in only.'));
};
