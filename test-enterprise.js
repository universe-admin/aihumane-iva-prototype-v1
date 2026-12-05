// IVA Enterprise e2e API test - boots the server with demo env (no AI keys),
// runs the full supervisor->engineer->review workflow plus RBAC negatives.
// Run: node test-enterprise.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PORT = 3100;
const BASE = 'http://localhost:' + PORT;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iva-test-'));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('PASS  ' + name); }
  else { failed++; console.log('FAIL  ' + name + (extra ? ' :: ' + extra : '')); }
}
function cookieOf(res) {
  const sc = res.headers.get('set-cookie') || '';
  const m = sc.match(/iva_sess=[^;]+/);
  return m ? m[0] : '';
}
async function call(method, url, body, cookie) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* html or empty */ }
  return { status: res.status, data, res };
}
// tiny 4x4 png
const TINY_IMG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAKklEQVR4nGP8//8/AzGAiShVDAwM/0kBI0Datm0bIcDIyEiCiampiREAALsCAb9q1hIAAAAASUVORK5CYII=', 'base64').toString('base64');

async function main() {
  const env = {
    ...process.env,
    PORT: String(PORT),
    USAGE_FILE: path.join(tmp, 'usage.json'),
    TASKS_FILE: path.join(tmp, 'tasks.json'),
    SESSION_SECRET: 'test-secret',
  };
  delete env.AWS_REGION; delete env.AWS_ACCESS_KEY_ID; delete env.AWS_SECRET_ACCESS_KEY;
  delete env.ANTHROPIC_API_KEY; delete env.OPENAI_API_KEY; delete env.GOOGLE_CLIENT_ID;

  const srv = spawn('node', ['server.js'], { cwd: __dirname, env, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => process.stderr.write('[server] ' + d));
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('server did not boot in 8s')), 8000);
    srv.stdout.on('data', d => { if (String(d).includes('listening')) { clearTimeout(to); resolve(); } });
  });

  try {
    // Pages
    for (const p of ['/', '/login', '/supervisor', '/engineer', '/flow', '/enterprise.css']) {
      const r = await fetch(BASE + p);
      ok('GET ' + p + ' -> 200', r.status === 200, 'got ' + r.status);
    }
    const cfg = (await call('GET', '/api/config')).data;
    ok('config exposes googleClientId key', 'googleClientId' in cfg);

    // Auth required
    let r = await call('GET', '/api/tasks');
    ok('tasks requires auth (401)', r.status === 401);
    r = await call('POST', '/api/auth/google', { idToken: 'junk' });
    ok('google auth 501 without client id', r.status === 501, 'got ' + r.status);

    // Demo logins
    const sup = await call('POST', '/api/auth/demo', { role: 'supervisor' });
    const supCookie = cookieOf(sup.res);
    ok('demo supervisor login', sup.status === 200 && sup.data.role === 'supervisor' && sup.data.demo === true);
    const eng = await call('POST', '/api/auth/demo', { role: 'engineer' });
    const engCookie = cookieOf(eng.res);
    ok('demo engineer login', eng.status === 200 && eng.data.role === 'engineer');
    r = await call('GET', '/api/me', null, supCookie);
    ok('/api/me returns supervisor', r.data.role === 'supervisor' && r.data.demo === true);
    r = await call('GET', '/api/integrations', null, supCookie);
    ok('integrations all demo-mode', r.data.jira.configured === false && r.data.servicenow.configured === false && r.data.zoho.configured === false);

    // RBAC: engineer cannot create
    r = await call('POST', '/api/tasks', { title: 'Nope', assigneeEmail: 'x@y.z' }, engCookie);
    ok('engineer cannot create task (403)', r.status === 403);

    // Create
    r = await call('POST', '/api/tasks', {
      title: 'Orange inspection batch A', description: 'Count good vs bad.',
      assigneeEmail: 'demo-engineer@iva.demo', priority: 'High', dueDate: '2026-12-01', platform: 'jira', ticketId: 'JIRA-77',
    }, supCookie);
    ok('supervisor creates task', r.status === 200 && r.data.task.status === 'assigned' && r.data.task.ticketId === 'JIRA-77');
    const taskId = r.data.task.id;
    ok('audit trail has creation + demo ticket-sync note', r.data.task.history.length === 2 && r.data.task.history[1].action === 'ticket-sync');

    // Visibility: engineer sees it
    r = await call('GET', '/api/tasks', null, engCookie);
    ok('engineer sees assigned task', r.data.tasks.some(t => t.id === taskId));

    // State machine negatives
    r = await call('POST', '/api/tasks/' + taskId + '/inspect', { image: TINY_IMG, mime: 'image/png' }, engCookie);
    ok('inspect before accept/start rejected (409)', r.status === 409);
    r = await call('POST', '/api/tasks/' + taskId + '/submit', {}, engCookie);
    ok('submit before start rejected (409)', r.status === 409);
    r = await call('POST', '/api/tasks/' + taskId + '/review', { decision: 'approve' }, engCookie);
    ok('engineer cannot review (403)', r.status === 403);

    // Accept -> start -> inspect
    r = await call('POST', '/api/tasks/' + taskId + '/accept', {}, engCookie);
    ok('engineer accepts', r.data.task.status === 'accepted');
    r = await call('POST', '/api/tasks/' + taskId + '/start', {}, engCookie);
    ok('engineer starts', r.data.task.status === 'in_progress');
    r = await call('POST', '/api/tasks/' + taskId + '/inspect', { image: TINY_IMG, mime: 'image/png' }, engCookie);
    ok('inspect returns demo result (no key)', r.status === 200 && r.data.engine === 'demo' && r.data.result.demo === true, JSON.stringify(r.data).slice(0, 200));
    ok('demo result has detections + counts fields', Array.isArray(r.data.result.oranges) && r.data.result.oranges.length > 0 && !!r.data.result.summary);
    r = await call('GET', '/api/tasks/' + taskId, null, supCookie);
    ok('image stored with task for review', r.data.task.inspection.images.length === 1 && r.data.task.inspection.images[0].dataUrl.startsWith('data:image/png;base64,'));
    ok('classification recorded on task', r.data.task.inspection.classification === 'good');

    // Ask IVA (demo reply)
    r = await call('POST', '/api/tasks/' + taskId + '/chat', { message: 'Are these oranges good or bad?' }, engCookie);
    ok('chat returns labeled demo reply', r.status === 200 && r.data.engine === 'demo' && /demo/i.test(r.data.reply));

    // Submit
    r = await call('POST', '/api/tasks/' + taskId + '/submit', { comments: 'One crate checked, looks fine.' }, engCookie);
    ok('engineer submits', r.status === 200 && r.data.task.status === 'submitted' && !!r.data.task.submittedAt);
    r = await call('POST', '/api/tasks/' + taskId + '/inspect', { image: TINY_IMG, mime: 'image/png' }, engCookie);
    ok('inspect after submit rejected (409)', r.status === 409);

    // Review negatives then reject -> resubmit -> approve
    r = await call('POST', '/api/tasks/' + taskId + '/review', { decision: 'maybe' }, supCookie);
    ok('bad decision rejected (400)', r.status === 400);
    r = await call('POST', '/api/tasks/' + taskId + '/review', { decision: 'reject', comment: 'Recheck crate 4.' }, supCookie);
    ok('supervisor rejects', r.data.task.status === 'rejected' && r.data.task.reviewNote === 'Recheck crate 4.');
    r = await call('POST', '/api/tasks/' + taskId + '/accept', {}, engCookie);
    ok('rejected task cannot be accepted again (409)', r.status === 409);
    // engineer can still see rejection note
    r = await call('GET', '/api/tasks/' + taskId, null, engCookie);
    ok('engineer sees rejection note', r.data.task.reviewNote === 'Recheck crate 4.');

    // second task full approve path
    r = await call('POST', '/api/tasks', { title: 'Batch B', assigneeEmail: 'demo-engineer@iva.demo' }, supCookie);
    const t2 = r.data.task.id;
    await call('POST', '/api/tasks/' + t2 + '/accept', {}, engCookie);
    await call('POST', '/api/tasks/' + t2 + '/start', {}, engCookie);
    await call('POST', '/api/tasks/' + t2 + '/inspect', { image: TINY_IMG, mime: 'image/png' }, engCookie);
    await call('POST', '/api/tasks/' + t2 + '/submit', { comments: 'done' }, engCookie);
    r = await call('POST', '/api/tasks/' + t2 + '/review', { decision: 'approve' }, supCookie);
    ok('supervisor approves second task', r.data.task.status === 'approved');

    // isolation: a different engineer cannot see the task
    const eng2 = await call('POST', '/api/auth/demo', { role: 'engineer', name: 'Other' });
    // demo engineer shares the demo mailbox, so use google-style isolation check via tampered cookie instead:
    const tampered = supCookie.replace(/iva_sess=([^.]+)\..*/, 'iva_sess=$1.deadsig');
    r = await call('GET', '/api/tasks', null, tampered);
    ok('tampered session rejected (401)', r.status === 401);

    // persistence: tasks.json written
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'tasks.json'), 'utf8'));
    ok('task store persisted to disk', saved.tasks.length === 2 && saved.tasks[0].history.length >= 6);

    // existing prototype endpoints still alive
    r = await fetch(BASE + '/api/usage');
    ok('/api/usage alive (cap counter)', r.status === 200);
  } finally {
    srv.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error('FATAL', e); process.exit(1); });
