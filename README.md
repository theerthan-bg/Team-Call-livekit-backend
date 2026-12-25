# TEAM CALL LiveKit Token Server

Secure server-side endpoint (`POST /api/livekit/token`) for TEAM CALL Android and Web. Compatible with **Vercel Hobby (serverless)**, **Render Free Web Service**, and **Google Cloud Run**.

What it enforces:
1. Validates the caller's Firebase Authentication ID token (`Authorization: Bearer <idToken>`) with revocation checking.
2. Confirms `decoded.uid` is listed in `teams/{teamId}.memberUids` (group call) or `dm_threads/{threadId}.participantUids` (1:1 direct call) in Firestore.
3. Confirms the call session document exists, is `ACTIVE`, and matches `roomName`.
4. Always derives LiveKit participant `identity` from `decoded.uid` (never from client input).
5. Mints a short-lived LiveKit `AccessToken` using server-only `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET`.

---

## Option A: Deploy to Vercel Hobby (Free Serverless, HTTPS Included)

### 1. Required Files (Already Included)
- `api/index.js` — Vercel serverless entry point exporting the shared Express app.
- `server.js` — Shared Express app (`module.exports = app`, skips `app.listen()` on Vercel).
- `vercel.json` — Rewrites all paths (`/`, `/health`, `/api/livekit/token`) to `/api` with `maxDuration: 10`.
- `.gitignore` / `.vercelignore` — Block `.env`, `.env.*`, `*service-account*.json`, `*firebase-adminsdk*.json`, and `.vercel/`.

### 2. Required Environment Variables (Add in Vercel Dashboard ONLY)
Go to **Project → Settings → Environment Variables** and add for **Production**:
- `LIVEKIT_URL` = `wss://<your-project>.livekit.cloud`
- `LIVEKIT_API_KEY` = *(your LiveKit API key)*
- `LIVEKIT_API_SECRET` = *(your LiveKit API secret — server-only, never in GitHub/Android)*
- `FIREBASE_PROJECT_ID` = `gen-lang-client-0825408807`
- `FIRESTORE_DATABASE_ID` = `ai-studio-android-teamcall-3ed9400b-8de6-4865-8d58-a99336783fc5`
- `FIREBASE_SERVICE_ACCOUNT_JSON` = *(single-line JSON from Firebase Console → Project Settings → Service Accounts → Generate new private key; or base64-encode as `FIREBASE_SERVICE_ACCOUNT_BASE64`)*
- Optional: `ALLOWED_ORIGIN` = `https://team-call.ai.studio`
- Optional: `LIVEKIT_TOKEN_TTL` = `1h`

> Never commit the Firebase service account `.json` or `.env` file to GitHub, and never put `LIVEKIT_API_SECRET` inside the Android app.

### 3. Deploy Steps (Manual — Choose Dashboard or CLI)
**Via Vercel Dashboard (GitHub):**
1. Push the repository to GitHub (confirm no `.env` or service account JSON is committed).
2. Open **https://vercel.com/new** and import your GitHub repository.
3. Set **Root Directory** to `backend/livekit-token-server`.
4. Leave **Framework Preset** as `Other`.
5. Add all Environment Variables listed above.
6. Click **Deploy**.

**Or via Vercel CLI:**
```bash
npm i -g vercel
cd backend/livekit-token-server
vercel login
vercel link
# Add env vars via Vercel dashboard or `vercel env add <NAME> production`
vercel --prod
```

### 4. Verify & Connect TEAM CALL Android
After deployment, verify your health endpoint:
```bash
curl https://<your-vercel-project>.vercel.app/health
```
Expected JSON:
```json
{"ok":true,"livekitConfigured":true,"livekitUrlValid":true,"firebaseConfigured":true,"databaseId":"ai-studio-android-teamcall-3ed9400b-8de6-4865-8d58-a99336783fc5"}
```
Then open **TEAM CALL → Video Call → Setup (gear icon)** and enter:
```text
https://<your-vercel-project>.vercel.app/api/livekit/token
```
Tap **Test Connection**, then tap **Save**.

### Vercel Hobby Caveats
- Hobby plan is intended for personal/non-commercial use and has a `10s` default serverless execution timeout (configured in `vercel.json`).
- Per-IP rate limiting in `server.js` is in-memory, so on serverless hosting it applies per warm instance rather than globally. For global rate limiting, enable Vercel Firewall/WAF or use Redis.

---

## Option B: Render Free Web Service (No Credit Card)
Use `backend/livekit-token-server/render.yaml` (`Root Directory: backend/livekit-token-server`, `Build: npm install --omit=dev`, `Start: npm start`, `Health Check: /health`) with the same environment variables listed above. Render Free Tier sleeps after 15 min idle (~50–90s wake time).

---

## Option C: Google Cloud Run (Requires GCP Billing)
```bash
gcloud config set project gen-lang-client-0825408807
cd backend/livekit-token-server
gcloud run deploy team-call-token-server \
  --source . \
  --region asia-east1 \
  --allow-unauthenticated \
  --set-env-vars "FIREBASE_PROJECT_ID=gen-lang-client-0825408807,FIRESTORE_DATABASE_ID=ai-studio-android-teamcall-3ed9400b-8de6-4865-8d58-a99336783fc5,ALLOWED_ORIGIN=https://team-call.ai.studio" \
  --set-secrets "LIVEKIT_URL=LIVEKIT_URL:latest,LIVEKIT_API_KEY=LIVEKIT_API_KEY:latest,LIVEKIT_API_SECRET=LIVEKIT_API_SECRET:latest"
```
(Cloud Run uses its default service account automatically, so `FIREBASE_SERVICE_ACCOUNT_JSON` is not needed there.)
