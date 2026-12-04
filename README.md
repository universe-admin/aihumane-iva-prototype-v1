# IVA - Intelligent Virtual Assistant (prototype)

**AI Humane Technologies Private Limited**

IVA turns what a field technician captures on site - a spoken or typed note,
equipment readings and photos - into a draft work order that a human
supervisor approves line by line. The human stays in the loop: nothing
becomes a work order until a person approves it.

Built for the Create AI Agents Championship (prototype stage).

## Run it (one command)

```bash
docker compose up --build
```

Then open http://localhost:3000

No keys, no .env file, no setup. The app starts and works out of the box.

## What works with no API key

- Two sample field visits (telecom tower, industrial pump) with realistic
  notes and readings. Edit the note, change the readings, add photos.
- **Camera auto-fill (demo mode)**: on a phone, "Snap nameplate / note
  photo" opens the camera. "Fill fields from photo" fills the note and
  readings with clearly-labeled sample values (the UI says they are demo
  values) so the whole flow can be tried with zero keys.
- **Generate draft lines**: the built-in rules engine reads the note
  (keyword findings) and checks every reading against its expected range,
  and drafts one work-order line per finding - priority, action and parts
  included.
- **Human approval**: approve or reject each line, change its priority.
  Finalizing is blocked while any line is still pending.
- **Work order**: approved lines become a copyable work order.

## Live assist (hands-free beta)

"Start live assist" opens the phone camera and mic continuously: the
technician works and talks, and IVA fills the visit as they go.

- **Live frames**: a frame is analyzed every 12 seconds (or on demand via
  "Analyze this frame now") through the same extraction route as camera
  auto-fill - Claude on Bedrock when keys are set, clearly-labeled sample
  values when they are not. Readings update in place, the note grows, and
  each analyzed frame is attached as a photo (latest six kept).
- **Voice**: continuous transcription uses the browser's own speech
  service (`SpeechRecognition`, Chrome/Edge on phone or desktop) - audio
  goes to the browser's speech service, never to an IVA key or server.
  Final phrases
  are appended to the visit note as they are recognized. Where the
  browser has no speech service, the log says so once and frame analysis
  keeps working.
- Every analysis is logged in the on-screen feed with its engine
  (Bedrock, Claude, OpenAI or demo), so nothing fills silently.

Roadmap: the same continuous mode on smartglasses, so the work order
completes itself while the technician keeps both hands on the job.

## What AI keys add (optional)

Set `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`, `ANTHROPIC_API_KEY`
and/or `OPENAI_API_KEY` (see `.env.example`) and restart. Keys are only
ever read from environment variables - never hardcoded, never committed.

- **Camera auto-fill (real)**: Claude Haiku 4.5 reads the photo -
  nameplate, gauge or handwritten note - and fills the note and reading
  fields from what it sees. Provider order: AWS Bedrock (needs the two AWS
  env vars; default region `ap-south-1`, India geo inference profile) ->
  direct Anthropic API (`ANTHROPIC_API_KEY`) -> `gpt-4o-mini`
  (`OPENAI_API_KEY`). Requests are signed in-process (AWS Signature V4) -
  no AWS SDK dependency. If the API call fails, the app falls back to
  labeled demo values and says so.
- **Draft lines** are written by `gpt-4o-mini` instead of the rules
  engine (`OPENAI_API_KEY`). If the API call fails, the app falls back to
  the rules engine and says so.
- **Voice notes**: record in the browser; audio is transcribed
  (`whisper-1`, `OPENAI_API_KEY`) and appended to the note.

Without keys, the UI shows an "AI key not set" badge and the affected
features answer with a clear "key not set" message or labeled demo data.
No feature breaks.

## How it fits together

```
Browser (public/)  --/api/draft, /api/extract, /api/transcribe-->  Express server (server.js)
                                                        |            |              |
                                                 rules engine    Claude vision   OpenAI (optional)
                                                 (default)       (optional)      (when key set)
                                                        |
                                                 demo extraction (no-key default)
```

- `server.js` - Express backend: sample jobs, rules engine, photo field
  extraction (Claude / OpenAI / labeled demo), optional OpenAI drafting
  and Whisper transcription.
- `index.html` / `app.js` / `style.css` - dependency-free frontend (no build step).
  Mobile-friendly: the camera button opens the phone camera directly.
- `Dockerfile` / `docker-compose.yml` - one-command run on port 3000.

## Prototype scope (honest list)

- Sample data only; no database, no login, no persistence.
- Photo field extraction is wired end to end and needs an Anthropic or
  OpenAI key for real readings; without one it returns labeled demo values.
- Voice transcription is wired end to end but needs an OpenAI key.
- One drafting pass per click; no multi-user or offline sync yet.

## Enterprise task-to-execution workflow (new)

Supervisors assign inspection tickets, field engineers complete them with the IVA
visual assistant, and supervisors approve the results - with a full audit trail.

- `/login` - Sign in with Google (ID-token flow; role comes from your email:
  `SUPERVISOR_EMAILS` env, everyone else is an engineer). A clearly labeled
  demo sign-in keeps the whole flow demonstrable without a Google client.
- `/supervisor` - create/assign tickets (title, engineer, priority, due date,
  platform: in-app, Jira, ServiceNow, Zoho), track status, review AI inspection
  reports with the captured photos, approve or send back with a note.
- `/engineer` - mobile-first ticket list; accept and start a ticket, capture
  with the camera (or upload), IVA detects and classifies each orange
  (good / bad / needs review, with reasons), ask IVA follow-up questions,
  submit the report.
- `/flow` - the interactive task-to-execution workflow diagram.

Sessions are HMAC-signed httpOnly cookies. Tasks persist in a JSON store on the
server's data volume. AI inspection and chat reuse the same Bedrock setup as
photo extraction, under the same $10 demo spend cap and hourly brake, with
labeled demo fallbacks whenever the AI is unavailable. Jira / ServiceNow / Zoho
connectors run in demo mode until credentials are set; tickets still carry the
platform label and ticket ID, and sync actions are logged in the audit trail.

Env: `GOOGLE_CLIENT_ID` (Web client, JS origin = app origin), `SESSION_SECRET`,
`SUPERVISOR_EMAILS` (comma-separated), optional `JIRA_*` / `SERVICENOW_*` /
`ZOHO_*`. Tests: `node test-enterprise.js` (37 assertions, offline) and
`node test-live.js <base-url>` (live API check).
