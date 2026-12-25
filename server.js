"use strict";

const express = require("express");
const admin = require("firebase-admin");
const { getFirestore } = require("firebase-admin/firestore");
const { AccessToken } = require("livekit-server-sdk");

const PORT = parseInt(process.env.PORT || "8080", 10);
const LIVEKIT_URL = (process.env.LIVEKIT_URL || "").trim();
const LIVEKIT_API_KEY = (process.env.LIVEKIT_API_KEY || "").trim();
const LIVEKIT_API_SECRET = (process.env.LIVEKIT_API_SECRET || "").trim();
const FIRESTORE_DATABASE_ID = (
  process.env.FIRESTORE_DATABASE_ID ||
  "ai-studio-android-teamcall-3ed9400b-8de6-4865-8d58-a99336783fc5"
).trim();
const ALLOWED_ORIGIN = (process.env.ALLOWED_ORIGIN || "").trim();
const TOKEN_TTL = process.env.LIVEKIT_TOKEN_TTL || "1h";

const ID_PATTERN = /^[a-zA-Z0-9_\-]{1,128}$/;
const ROOM_PATTERN = /^[a-zA-Z0-9_\-]{3,120}$/;

let firebaseConfigured = false;
let firebaseInitError = "";

function loadServiceAccountFromEnv() {
  const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  const rawBase64 = (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 || "").trim();
  if (rawJson) {
    return JSON.parse(rawJson);
  }
  if (rawBase64) {
    return JSON.parse(Buffer.from(rawBase64, "base64").toString("utf8"));
  }
  return null;
}

if (!admin.apps.length) {
  try {
    const serviceAccount = loadServiceAccountFromEnv();
    if (serviceAccount) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        projectId:
          serviceAccount.project_id ||
          process.env.GOOGLE_CLOUD_PROJECT ||
          process.env.FIREBASE_PROJECT_ID ||
          undefined,
      });
      firebaseConfigured = true;
    } else {
      // Falls back to GOOGLE_APPLICATION_CREDENTIALS or Cloud Run default service account.
      admin.initializeApp({
        projectId: process.env.GOOGLE_CLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || undefined,
      });
      firebaseConfigured = Boolean(
        process.env.GOOGLE_APPLICATION_CREDENTIALS ||
          process.env.K_SERVICE ||
          process.env.FUNCTION_TARGET
      );
    }
  } catch (err) {
    firebaseInitError =
      err && err.message ? err.message : "Invalid Firebase service account configuration.";
    console.error("Firebase Admin initialization error:", firebaseInitError);
  }
}

const db = admin.apps.length ? getFirestore(admin.app(), FIRESTORE_DATABASE_ID) : null;
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "16kb" }));

// Handle malformed JSON request bodies cleanly without leaking stack traces.
app.use((err, _req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Malformed JSON request body." });
  }
  return next(err);
});

// Optional CORS allowlist for the TEAM CALL web client.
app.use((req, res, next) => {
  if (ALLOWED_ORIGIN && req.headers.origin === ALLOWED_ORIGIN) {
    res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  }
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  return next();
});

// Simple per-IP in-memory rate limiter (30 requests/minute).
const rateWindowMs = 60_000;
const rateMax = 30;
const rateBuckets = new Map();

function checkRateLimit(req, res, next) {
  const ip = (req.ip || req.socket.remoteAddress || "unknown").toString();
  const now = Date.now();
  if (rateBuckets.size > 1000) {
    for (const [key, val] of rateBuckets.entries()) {
      if (now > val.resetAt) rateBuckets.delete(key);
    }
  }
  const entry = rateBuckets.get(ip);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(ip, { count: 1, resetAt: now + rateWindowMs });
    return next();
  }
  if (entry.count >= rateMax) {
    return res.status(429).json({ error: "Too many token requests. Try again shortly." });
  }
  entry.count += 1;
  return next();
}

function isValidLiveKitUrl(url) {
  return typeof url === "string" && (url.startsWith("wss://") || url.startsWith("ws://"));
}

function isLiveKitConfigured() {
  return Boolean(isValidLiveKitUrl(LIVEKIT_URL) && LIVEKIT_API_KEY && LIVEKIT_API_SECRET);
}

app.get("/", (_req, res) => {
  res.json({
    service: "TEAM CALL LiveKit Token Server",
    ok: true,
    livekitConfigured: isLiveKitConfigured(),
    firebaseConfigured,
    endpoints: {
      health: "GET /health",
      token: "POST /api/livekit/token",
    },
  });
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    livekitConfigured: isLiveKitConfigured(),
    livekitUrlValid: isValidLiveKitUrl(LIVEKIT_URL),
    firebaseConfigured,
    databaseId: FIRESTORE_DATABASE_ID,
  });
});

app.post("/api/livekit/token", checkRateLimit, async (req, res) => {
  if (!db) {
    return res.status(503).json({
      error:
        "Firebase Admin credentials are not configured on this server (set FIREBASE_SERVICE_ACCOUNT_JSON or GOOGLE_APPLICATION_CREDENTIALS).",
    });
  }
  if (!isLiveKitConfigured()) {
    return res.status(503).json({
      error:
        "LiveKit server credentials are not configured (set LIVEKIT_URL as wss://..., LIVEKIT_API_KEY, and LIVEKIT_API_SECRET).",
    });
  }

  const authHeader = String(req.headers.authorization || "");
  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Missing Authorization Bearer token." });
  }
  const idToken = authHeader.slice("Bearer ".length).trim();
  if (!idToken) {
    return res.status(401).json({ error: "Empty Firebase ID token." });
  }

  let decoded;
  try {
    decoded = await admin.auth().verifyIdToken(idToken, true);
  } catch (_err) {
    return res.status(401).json({ error: "Invalid or expired Firebase ID token." });
  }

  const teamId = typeof req.body?.teamId === "string" ? req.body.teamId.trim() : "";
  const threadId = typeof req.body?.threadId === "string" ? req.body.threadId.trim() : "";
  const callId = typeof req.body?.callId === "string" ? req.body.callId.trim() : "";
  const requestedRoom = typeof req.body?.roomName === "string" ? req.body.roomName.trim() : "";
  const rawName = typeof req.body?.participantName === "string" ? req.body.participantName.trim() : "";

  const isDirectCall = !teamId && Boolean(threadId);
  if ((!teamId && !threadId) || !ID_PATTERN.test(callId) || !ROOM_PATTERN.test(requestedRoom)) {
    return res.status(400).json({ error: "Invalid teamId/threadId, callId, or roomName." });
  }
  if (isDirectCall ? !ID_PATTERN.test(threadId) : !ID_PATTERN.test(teamId)) {
    return res.status(400).json({ error: "Invalid conversation ID." });
  }

  try {
    let call;
    let role = "MEMBER";
    let scopeMeta = {};

    if (isDirectCall) {
      const threadRef = db.collection("dm_threads").document(threadId);
      const callRef = threadRef.collection("calls").document(callId);
      const [threadSnap, callSnap] = await Promise.all([threadRef.get(), callRef.get()]);
      if (!threadSnap.exists) {
        return res.status(404).json({ error: "Direct conversation not found." });
      }
      const thread = threadSnap.data() || {};
      const participantUids = Array.isArray(thread.participantUids) ? thread.participantUids : [];
      if (!participantUids.includes(decoded.uid)) {
        return res.status(403).json({ error: "You are not a participant in this conversation." });
      }
      if (!callSnap.exists) {
        return res.status(404).json({ error: "Call session not found." });
      }
      call = callSnap.data() || {};
      scopeMeta = { threadId, callId, scope: "DIRECT" };
    } else {
      const teamRef = db.collection("teams").document(teamId);
      const callRef = teamRef.collection("calls").document(callId);
      const [teamSnap, callSnap] = await Promise.all([teamRef.get(), callRef.get()]);

      if (!teamSnap.exists) {
        return res.status(404).json({ error: "Team not found." });
      }
      const team = teamSnap.data() || {};
      const memberUids = Array.isArray(team.memberUids) ? team.memberUids : [];
      if (!memberUids.includes(decoded.uid)) {
        return res.status(403).json({ error: "You are not a member of this team." });
      }

      if (!callSnap.exists) {
        return res.status(404).json({ error: "Call session not found." });
      }
      call = callSnap.data() || {};
      const isOwner = decoded.uid === team.ownerId;
      const isAdmin = isOwner || (Array.isArray(team.adminUids) && team.adminUids.includes(decoded.uid));
      role = isOwner ? "OWNER" : isAdmin ? "ADMIN" : "MEMBER";
      scopeMeta = { teamId, callId, role, scope: "GROUP" };
    }

    if (call.status !== "ACTIVE") {
      return res.status(409).json({ error: "This call session has already ended." });
    }
    if (call.roomName !== requestedRoom) {
      return res.status(400).json({ error: "roomName does not match the active call session." });
    }

    // Participant identity ALWAYS comes from the verified Firebase ID token, never client input.
    const identity = decoded.uid;
    const displayName = (rawName || decoded.name || "Member").slice(0, 80);

    const accessToken = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity,
      name: displayName,
      ttl: TOKEN_TTL,
      metadata: JSON.stringify(scopeMeta),
    });

    accessToken.addGrant({
      room: call.roomName,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    const token = await accessToken.toJwt();
    return res.status(200).json({
      token,
      url: LIVEKIT_URL,
      roomName: call.roomName,
      identity,
      expiresIn: TOKEN_TTL,
    });
  } catch (err) {
    console.error("LiveKit token generation failed:", err && err.message ? err.message : "unknown error");
    return res.status(500).json({ error: "Failed to generate LiveKit access token." });
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: "Route not found. Use GET /health or POST /api/livekit/token." });
});

module.exports = app;

if (require.main === module && !process.env.VERCEL) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`TEAM CALL LiveKit token server listening on port ${PORT}`);
  });
}
