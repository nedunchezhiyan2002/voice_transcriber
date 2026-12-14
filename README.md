# Vaani: Real-Time Multilingual Speech-to-Text

Vaani transcribes live speech in **English, Hindi and code-switched Hinglish**. You talk into the browser and the transcript appears as you speak. Finished transcripts are saved to PostgreSQL, where you can search, edit, export and play them back.

- **Live transcription**: AudioWorklet mic capture, then 16 kHz 16-bit mono PCM over a WebSocket, then **Gemini Live** (`gemini-3.8-live`, `v1alpha`). Partial and final transcripts stream back as you speak.
- **Pluggable STT providers** behind one `STTProvider` interface:
  - Gemini Live (primary, streaming)
  - self-hosted **Whisper** (any OpenAI-compatible server, e.g. faster-whisper-server)
  - the browser's **Web Speech API**, used when no server provider is configured
- **Accounts**: email and password sign-in. Each user sees only their own transcriptions, and only signed-in users can record (which spends the server's speech-to-text quota).
- **History dashboard** with full CRUD: paginated list, keyword search, language filter, inline editing of title and text, copy, `.txt`/`.json` export, delete with confirmation.
- **Read Aloud**: uses the browser's `speechSynthesis` by default. Can instead use a self-hosted Kokoro/Piper server through `/api/tts`. No paid services are required.
- **Production-ready setup**:
  - Zod validation, pino structured logging, `/api/health`
  - Helmet, CORS, and an origin check on WebSocket connections
  - graceful shutdown and automatic migrations
  - Docker image and docker-compose
  - Render/Railway/Vercel configs
  - Vitest + Supertest test suite

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser · React + Vite + Tailwind"]
    MIC["Microphone<br/>getUserMedia"] --> WL["AudioWorklet<br/>resample → 16 kHz PCM16"]
    WL -->|binary frames ~100 ms| WSC["ServerStreamEngine<br/>reconnect + buffering"]
    MIC -.->|no server provider| WSP["WebSpeechEngine<br/>(browser fallback)"]
    UI["Recorder · History dashboard"]
    WSC --> UI
    WSP --> UI
  end

  subgraph Server["Node.js · Express + ws"]
    WSH["/ws/transcribe<br/>session handler"] --> REG["ProviderRegistry<br/>STTProvider interface"]
    REG --> GEM["GeminiLiveProvider"]
    REG --> WHI["WhisperHttpProvider<br/>energy VAD → WAV"]
    API["REST /api/transcriptions<br/>Zod → Service → Repository"]
    TTS["/api/tts proxy"]
  end

  WSC <-->|ws://…/ws/transcribe<br/>JSON control + PCM| WSH
  UI <-->|fetch| API
  GEM <-->|BidiGenerateContent v1alpha| GEMINI[("Gemini Live API<br/>gemini-3.8-live")]
  WHI -->|POST /v1/audio/transcriptions| WHISPER[("faster-whisper<br/>(optional)")]
  TTS -->|POST /v1/audio/speech| KOKORO[("Kokoro / Piper<br/>(optional)")]
  API --> PG[("PostgreSQL")]
```

### Repository layout

```
├── client/                      React + TypeScript + Vite + Tailwind v4
│   ├── public/worklets/pcm-capture.js   AudioWorklet: mono mixdown, resampling, PCM16 chunks
│   └── src/
│       ├── audio/               MicRecorder (AudioWorklet → ScriptProcessor fallback), resampler
│       ├── lib/engines/         ServerStreamEngine (WebSocket), WebSpeechEngine (browser fallback)
│       ├── hooks/               useTranscriber (recording state machine), useTranscriptions (CRUD)
│       └── components/          RecorderPanel, Waveform, HistoryPanel, TranscriptionCard, …
├── server/                      Node.js + TypeScript + Express 5 + ws
│   ├── src/
│   │   ├── config/env.ts        Zod-validated environment
│   │   ├── db/                  pg pool, SQL migration runner, migrations/*.sql
│   │   ├── repositories/        PgTranscriptionRepository (parameterised SQL)
│   │   ├── services/            TranscriptionService, stt/ (providers + registry), tts/
│   │   ├── routes/              transcriptions, health, config, tts
│   │   ├── ws/                  /ws/transcribe protocol + handler
│   │   ├── middleware/          validation + error handling
│   │   ├── app.ts               Express app composition (dependency-injected, testable)
│   │   └── index.ts             bootstrap, migrations, graceful shutdown
│   └── test/                    Vitest + Supertest (pg-mem and optional real PostgreSQL)
├── Dockerfile                   single-container full-stack image
├── docker-compose.yml           PostgreSQL (+ app, optional Whisper / Kokoro profiles)
├── render.yaml · railway.json · client/vercel.json
└── .env.example
```

---

## Quick start (local development)

**Prerequisites:** Node.js ≥ 20 and Docker (only for PostgreSQL). Optionally, a [Gemini API key](https://aistudio.google.com/apikey).

```bash
npm install                      # installs both workspaces
cp .env.example .env             # then set GEMINI_API_KEY (optional, see below)
docker compose up -d db          # PostgreSQL 17 on localhost:5432
npm run dev                      # API on :8080 + Vite on :5173 (proxies /api and /ws)
```

Open **http://localhost:5173**, choose a language hint, press **Start recording** and speak.

Database migrations run automatically on startup. To run them by hand, use `npm run migrate`.

> **No Gemini key?** The app still works. `/api/config` reports Gemini as unavailable, the UI shows a notice, and recording falls back to Whisper (if `WHISPER_URL` is set) or to the browser's Web Speech API (Chrome/Edge).

### Full stack in Docker

```bash
docker compose up --build        # http://localhost:8080 (Express serves the built React app)
docker compose --profile whisper --profile tts up --build   # + self-hosted Whisper and Kokoro
```

When you use the optional profiles, uncomment `WHISPER_URL` / `TTS_HTTP_URL` in the `app` service of `docker-compose.yml`.

### Scripts (repository root)

| Command | Description |
| --- | --- |
| `npm run dev` | Server (tsx watch) + client (Vite) with hot reload |
| `npm run typecheck` | Type-check server (including tests) and client |
| `npm test` | Backend unit and API tests |
| `npm run build` | Compile server to `server/dist` and build client to `client/dist` |
| `npm start` | Run the production server (serves `client/dist` if it exists) |
| `npm run migrate` | Apply pending SQL migrations |

---

## Environment variables

All server variables are validated at startup (`server/src/config/env.ts`). If any are invalid, the server prints every problem and exits.

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | HTTP + WebSocket listen address |
| `NODE_ENV` | `development` | `production` enables strict CORS and JSON logs |
| `LOG_LEVEL` | `info` | pino level (`silent` … `trace`) |
| `DATABASE_URL` | `postgres://vaani:vaani@localhost:5432/vaani` | PostgreSQL connection string |
| `DATABASE_SSL` | `false` | `true` for managed Postgres that requires TLS (Neon, Supabase, external Render URLs) |
| `DATABASE_POOL_MAX` | `10` | Connection pool size |
| `RUN_MIGRATIONS_ON_START` | `true` | Apply `server/src/db/migrations/*.sql` on boot |
| `ALLOW_SIGNUPS` | `true` | Allow new accounts. Set `false` after creating your own to close the app to newcomers. |
| `SESSION_COOKIE_SAMESITE` | `lax` | `none` only when the frontend is on a different site (Option B below); the cookie is then also `Secure`. |
| `CORS_ORIGINS` | *(empty)* | Comma-separated frontend origins (needed only when the frontend is on another domain). `*` allows any origin. In development every origin is allowed. |
| `STT_DEFAULT_PROVIDER` | `gemini` | `gemini` \| `whisper` \| `browser`. If the chosen provider is unavailable, the next available one is used. |
| `GEMINI_API_KEY` | *(empty)* | Enables Gemini Live |
| `GEMINI_MODEL` | `gemini-3.8-live` | Live model name |
| `GEMINI_API_VERSION` | `v1alpha` | Gemini API version used for Live sessions |
| `GEMINI_RESPONSE_MODALITY` | `AUDIO` | `AUDIO` for native-audio Live models, `TEXT` for half-cascade models. The model's reply is ignored; only input transcription is used. |
| `MAX_SESSION_SECONDS` | `3600` | Maximum audio length of one recording |
| `WHISPER_URL` | *(empty)* | Base URL of an OpenAI-compatible transcription server |
| `WHISPER_MODEL` | `Systran/faster-whisper-small` | Model name sent to the Whisper server |
| `TTS_HTTP_URL` | *(empty)* | Base URL of an OpenAI-compatible `/v1/audio/speech` server (Kokoro-FastAPI, openedai-speech + Piper) |
| `TTS_MODEL` / `TTS_VOICE` | `kokoro` / `af_heart` | Model and voice for server TTS |
| `CLIENT_DIST_DIR` | `../client/dist` if present | Built SPA to serve from Express |
| `VITE_API_URL` | *(empty)* | **Client, build time.** Backend URL when the frontend is hosted separately. Leave empty for same-origin. |
| `VITE_WS_URL` | *(derived)* | **Client, build time.** Override for the WebSocket base URL |

---

## How live transcription works

1. **Capture.** `MicRecorder` opens the mic with echo cancellation and noise suppression. It connects the mic to an `AudioWorkletNode` (`pcm-capture.js`), which:
   - mixes the audio down to mono
   - resamples it from the device rate (usually 44.1/48 kHz) to **16 kHz**, using box-filter averaging as a cheap anti-alias filter
   - converts it to **Int16 LE** and posts ~100 ms chunks

   On browsers without AudioWorklet, a `ScriptProcessorNode` runs the same resampler. An `AnalyserNode` drives the live waveform and level meter.
2. **Stream.** `ServerStreamEngine` opens `ws(s)://<host>/ws/transcribe`, sends a `start` message, then streams binary PCM frames.
   - If the connection drops, it reconnects with exponential backoff (up to 5 tries) and buffers up to 15 s of audio meanwhile.
   - Words from an interrupted utterance are kept rather than lost.
3. **Recognise.** The server's `GeminiLiveProvider` splits the audio into phrases itself and sends **each phrase over its own short Live connection**, with the next connection opened in advance:
   - Why: Gemini Live is a conversation API. With its own voice detection it only transcribes after a clear pause, and while the model is replying it skips the following audio. On continuous sound (a video or song) an 86 s recording produced two fragments; per-phrase connections produced 14 lines.
   - A phrase ends at the first 200 ms quiet moment after 3 s of audio, or at 9 s. Thresholds adapt to the room's noise floor. Silence between phrases is not sent.
   - Each connection uses:
   - `inputAudioTranscription.languageCodes` set from the UI hint: Auto → `en-IN, hi-IN`, English → `en-IN, en-US`, Hindi → `hi-IN`. The order matters. With `hi-IN` first, English words get transliterated into Devanagari. With `en-IN` first, Hindi is still written in Devanagari and Hinglish comes out romanized. Pick **Hindi** to get everything in Devanagari.
   - manual activity detection (`activityStart` / `activityEnd` around the phrase)

   A phrase's text usually arrives about 1 s after it ends and is shown as a **partial**. It becomes **final** when the model starts its reply, 1.2 s after the last text, or after 6 s. Finals are emitted in spoken order even if a later phrase answers first.
   - The `WhisperHttpProvider` works differently: an adaptive energy VAD splits the audio on pauses, and each utterance is posted to the Whisper server as a WAV file.
4. **Language tagging.** Each final utterance is tagged `en`, `hi` or `hi-en` (Hinglish). The tag comes from a script- and lexicon-based detector (Devanagari ratio plus common romanised Hindi words), falling back to the provider's language code. The recording's overall language is the merged tag.
5. **Stop and save.** On stop, the server flushes trailing audio and waits for the last transcripts, then reports the duration. The UI opens a review editor where you can set a title and fix the text before saving (`POST /api/transcriptions`).

Pause ends the current phrase so Gemini transcribes what it heard. Audio captured while paused is dropped, and the timer stops.

### WebSocket protocol: `/ws/transcribe`

| Direction | Message |
| --- | --- |
| client → server | `{"type":"start","language":"auto"\|"en"\|"hi","provider"?:"gemini"\|"whisper","sampleRate":16000}` |
| client → server | binary frames: 16-bit little-endian mono PCM |
| client → server | `{"type":"pause"}` · `{"type":"resume"}` · `{"type":"stop"}` · `{"type":"ping"}` |
| server → client | `{"type":"ready","sessionId","provider","language"}` |
| server → client | `{"type":"status","status":"connecting"\|"ready"\|"reconnecting"\|"paused"\|"listening"}` |
| server → client | `{"type":"partial","segmentId","text"}`: replaces the previous partial |
| server → client | `{"type":"final","segmentId","text","language"}` |
| server → client | `{"type":"error","code","message","fatal"}` |
| server → client | `{"type":"stopped","durationSeconds","language"}`, then the socket closes with code 1000 |

---

## REST API

| Method & path | Description |
| --- | --- |
| `GET /api/health` | `200 {status:"ok",database:"up",providers:{…}}`, or `503` if the database is down |
| `GET /api/config` | Available providers, default provider, language options, TTS capabilities |
| `POST /api/auth/register` | Body: `{email, password}` (8–128 characters). Creates the account and signs in: `201 {user}` plus the session cookie. `409` if the email is taken. |
| `POST /api/auth/login` | Body: `{email, password}`. `200 {user}` plus the session cookie, or `401 invalid_credentials`. Limited to 20 attempts per 15 minutes per IP. |
| `POST /api/auth/logout` | Deletes the session and clears the cookie. `204` |
| `GET /api/auth/me` | `{user}` when signed in, `{user: null}` otherwise |

Everything under `/api/transcriptions` and `/api/tts`, and the `/ws/transcribe` WebSocket, requires a signed-in session (`401` otherwise). Transcription routes only see the caller's own rows: another user's id returns `404`, exactly like a missing one.

| Method & path | Description |
| --- | --- |
| `GET /api/transcriptions?q=&language=&page=1&pageSize=20` | Paginated list, newest first. `q` is a case-insensitive literal substring match on title and content. `language` is one of `en`, `hi`, `hi-en`, `unknown`. |
| `GET /api/transcriptions/:id` | Single transcription (`404` if missing, `400` for a malformed UUID) |
| `POST /api/transcriptions` | Body: `{content, title?, provider?, duration_seconds?, language_detected?}`. Title, word count and language are derived when omitted. Returns `201` with a `Location` header. |
| `PATCH /api/transcriptions/:id` | Body: `{title?, content?, language_detected?}`. Editing content recomputes word count and language. |
| `DELETE /api/transcriptions/:id` | Returns `204` |
| `POST /api/tts` | Body: `{text, voice?}`. Returns audio from the configured TTS server, or `503` if none is configured. |

Errors share one format: `{"error":{"code":"validation_error","message":"…","details":[{"path":"content","message":"…"}]}}`.

### Schema (`server/src/db/migrations/`)

`users`: `id` UUID PK, `email` (unique, lower-cased), `password_hash` (scrypt with a random salt), `created_at`.

`sessions`: `token_hash` PK (SHA-256 of the cookie token, so a database leak exposes no live session), `user_id`, `created_at`, `expires_at` (30 days).

`transcriptions` columns:

- `user_id` UUID, references `users` (deleting a user deletes their transcriptions)

- `id` UUID PK
- `title`
- `content`
- `language_detected`
- `provider`
- `duration_seconds` NUMERIC
- `word_count`
- `created_at`, `updated_at` TIMESTAMPTZ

There are indexes on `(user_id, created_at DESC)`, `created_at DESC` and `language_detected`. Transcriptions saved before accounts existed belong to the **first account created**.

---

## Testing

```bash
npm test                                   # 85 server tests, no external services needed
TEST_DATABASE_URL=postgres://vaani:vaani@localhost:5432/vaani npm test   # + real PostgreSQL integration test
```

The API tests use **pg-mem**, an in-process PostgreSQL emulator. They run the **real SQL migrations and the real repository**, so the production data layer is tested without Docker. The integration test runs the same CRUD lifecycle against a real PostgreSQL server in a throwaway schema.

| File | Covers |
| --- | --- |
| `transcriptions.api.test.ts` | Every CRUD route, validation errors, malformed JSON, search (including literal `%`/`_`), language filter, pagination, 404s, derived fields, health/config/TTS endpoints |
| `auth.api.test.ts` | Sign-up, sign-in, sign-out, cookie flags, password hashing, duplicate emails, expired sessions, closed sign-ups, rate limiting, 401s for signed-out callers, isolation between users, first account claiming older rows |
| `ws.test.ts` | WebSocket protocol: partial/final streaming, pause/resume, duration, provider failures, browser-fallback signalling, invalid messages, disconnect cleanup, origin rejection, 401 for signed-out upgrades |
| `providers.test.ts` | Gemini Live phrase splitting, one connection per phrase, in-order finals, silence skipping, finish/flush, setup rejection (with a simulated Live client); Whisper VAD segmentation, request ordering, error handling |
| `text.test.ts` | Language detection (English/Hindi/Hinglish/romanised Hindi), word count, titles, WAV encoding, origin policy |
| `postgres.integration.test.ts` | Migrations (idempotent), the CRUD lifecycle and per-user isolation on real PostgreSQL |

---

## Deployment

The server accepts both REST and WebSocket traffic on **one port**, so any platform that supports WebSockets works. Health check path: `/api/health`.

### Option A: one container (Render or Railway)

The `Dockerfile` builds the client and server, and Express serves the SPA, API and WebSocket from the same origin. You don't need to set CORS or `VITE_API_URL`.

**Render (Blueprint).**
1. Push the repo to GitHub.
2. In Render, choose **New → Blueprint** and select the repo. `render.yaml` creates one Docker web service. The database is external (Neon, free and non-expiring).
3. When prompted, enter `DATABASE_URL` (the Neon pooled connection string) and `GEMINI_API_KEY`.
4. Deploy. Migrations run on boot. On the free plan the service sleeps after 15 minutes without traffic, so the first request after that takes about a minute.

**Railway.**
1. Create a project and choose **Deploy from GitHub repo**. `railway.json` selects the Dockerfile and health check.
2. Add a **PostgreSQL** service.
3. On the app service, set `DATABASE_URL=${{Postgres.DATABASE_URL}}` and `GEMINI_API_KEY`.
4. Under Networking, generate a public domain.

**Any Docker host (Fly.io, Cloud Run, a VPS).**
```bash
docker build -t vaani .
docker run -p 8080:8080 -e DATABASE_URL=postgres://… -e DATABASE_SSL=true -e GEMINI_API_KEY=… vaani
```
On Cloud Run, raise the request timeout to cover long recordings. WebSockets are supported.

### Option B: separate frontend (Vercel) and backend (Render/Railway) with Neon

1. **Database (Neon).** Create a project and copy the pooled connection string.
2. **Backend.** Deploy the Docker image as in Option A, with these variables:
   - `DATABASE_URL=<neon url>`
   - `DATABASE_SSL=true`
   - `GEMINI_API_KEY=…`
   - `CORS_ORIGINS=https://<your-app>.vercel.app`
   - `SESSION_COOKIE_SAMESITE=none` (the session cookie has to cross sites)
3. **Frontend (Vercel).**
   1. Import the repo and set **Root Directory** to `client`. `client/vercel.json` configures the Vite build and the SPA rewrites.
   2. Add the environment variable `VITE_API_URL=https://<your-backend-host>`. The WebSocket URL is derived from it automatically (`wss://…/ws/transcribe`).
   3. Deploy.

### Production checklist

- [ ] Serve over **HTTPS**. Browsers only allow microphone access on secure origins (localhost is exempt).
- [ ] Set `NODE_ENV=production`, plus `CORS_ORIGINS` if the frontend is on another domain.
- [ ] Set `DATABASE_SSL=true` for managed databases that need TLS.
- [ ] Create your own account first: it inherits transcriptions saved before sign-in existed. Set `ALLOW_SIGNUPS=false` if only you should use the app.
- [ ] Keep `GEMINI_API_KEY` server-side only. The browser never sees it; audio is proxied through the backend.
- [ ] Optional self-hosted services:
  - Whisper: `docker run -p 8000:8000 fedirz/faster-whisper-server:latest-cpu`, then set `WHISPER_URL`
  - Kokoro TTS: `docker run -p 8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu`, then set `TTS_HTTP_URL`

---

## Browser support

- **Live capture (Gemini/Whisper):** any modern browser with AudioWorklet (Chrome, Edge, Firefox, Safari 14.1+). Older browsers fall back to ScriptProcessorNode automatically.
- **Web Speech fallback:** Chrome and Edge. It uses the `hi-IN` locale for Auto/Hindi, which also recognises English words, and `en-IN` for English.
- **Read Aloud:** any browser with `speechSynthesis`. A Hindi voice is picked automatically for Devanagari text when the OS provides one.
