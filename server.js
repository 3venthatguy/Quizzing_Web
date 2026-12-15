"use strict";

/*
 * Tiny server for the quiz generator (no dependencies, Node 18+).
 *  - Serves the static site (index.html, styles.css, app.js).
 *  - POST /api/generate { topics, count } → calls Gemini, returns JSON questions.
 * The Gemini API key lives only here (read from .env), never in the browser.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");

/* ---------------- config ---------------- */

loadEnv(path.join(__dirname, ".env"));

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash";
// Tried in order after MODEL if it is busy, unavailable or too slow.
const FALLBACK_MODELS = ["gemini-flash-latest", "gemini-3.5-flash-lite"];
const REQUEST_TIMEOUT_MS = 120_000;
const PORT = Number(process.env.PORT) || 3000;
const MAX_QUESTIONS = 50;
const MAX_TOPICS_LENGTH = 2000;

if (!API_KEY) {
  console.error("Missing GEMINI_API_KEY. Add it to a .env file (see .env.example).");
  process.exit(1);
}

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) {
      process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
    }
  }
}

/* ---------------- prompt + Gemini ---------------- */

function buildPrompt(topics, count) {
  return [
    `Create a quiz of exactly ${count} question${count === 1 ? "" : "s"} covering the following topics:`,
    topics,
    "",
    "Spread the questions across the topics and vary the difficulty.",
    "Answers should be short and open-ended (not multiple choice).",
    "",
    "For each question provide:",
    "- concept: a short label (2-5 words) naming the specific concept the question tests",
    "- question: see the two cases below",
    "- hint: a helpful nudge that does not give the answer away",
    "- parts: the list of things the student must answer, each with a prompt and a concise answer",
    "",
    "Most questions are SINGLE-PART:",
    "  - question is the complete question itself and must end with a question mark",
    "    (e.g. \"In which city was Archduke Franz Ferdinand assassinated?\").",
    "  - parts has exactly one item whose prompt is \"\" (empty).",
    "Use MULTI-PART (2-4 parts) only when a question naturally has distinct sub-answers",
    "(multi-step problems, compare/contrast, naming several related items):",
    "  - question is the shared setup or context (it may be a statement).",
    "  - each part's prompt is its own sub-question ending with a question mark.",
    "Never write a question that is only a statement with nothing to answer.",
    "- explanation: a brief explanation (1-3 sentences) of why the answer(s) are correct",
  ].join("\n");
}

const QUESTION_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      concept: { type: "STRING" },
      question: { type: "STRING" },
      hint: { type: "STRING" },
      parts: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            prompt: { type: "STRING" },
            answer: { type: "STRING" },
          },
          required: ["prompt", "answer"],
          propertyOrdering: ["prompt", "answer"],
        },
      },
      explanation: { type: "STRING" },
    },
    required: ["concept", "question", "hint", "parts", "explanation"],
    propertyOrdering: ["concept", "question", "hint", "parts", "explanation"],
  },
};

async function callGemini(model, prompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": API_KEY },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        thinkingConfig: { thinkingLevel: "low" }, // quiz writing doesn't need deep reasoning; much faster
        responseMimeType: "application/json",
        responseSchema: QUESTION_SCHEMA,
      },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body?.error?.message || `Gemini request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }

  const text = body?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("");
  if (!text) throw new Error("Gemini returned an empty response.");
  return text;
}

/**
 * Tries the configured model, then each fallback model in turn. If every model
 * is busy, waits briefly and makes one more pass.
 * Bad requests and auth errors (400/401/403) stop immediately, since another
 * model wouldn't fix them; anything else (busy, unavailable, timeout) moves on.
 */
async function generateQuestionsText(prompt) {
  const models = [...new Set([MODEL, ...FALLBACK_MODELS])];
  const rounds = 2;
  let lastErr;
  for (let round = 1; round <= rounds; round++) {
    for (const model of models) {
      try {
        return await callGemini(model, prompt);
      } catch (err) {
        lastErr = err;
        console.warn(`[gemini] ${model} failed: ${err.message}`);
        if ([400, 401, 403].includes(err.status)) throw err;
      }
    }
    if (round < rounds) await new Promise((r) => setTimeout(r, 4000));
  }
  throw lastErr;
}

/* ---------------- HTTP ---------------- */

const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
};

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function readBody(req, limit = 10_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function handleGenerate(req, res) {
  let input;
  try {
    input = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: "Invalid request." });
  }

  const topics = typeof input.topics === "string" ? input.topics.trim().slice(0, MAX_TOPICS_LENGTH) : "";
  const count = Math.min(MAX_QUESTIONS, Math.max(1, parseInt(input.count, 10) || 5));
  if (!topics) return sendJson(res, 400, { error: "Please enter at least one topic." });

  try {
    const text = await generateQuestionsText(buildPrompt(topics, count));
    const questions = JSON.parse(text);
    sendJson(res, 200, { questions });
  } catch (err) {
    console.error("[generate]", err.message);
    const busy = err.status === 429 || err.status === 503;
    sendJson(res, 502, {
      error: busy
        ? "The AI service is busy right now. Please try again in a moment."
        : "Couldn't generate the quiz. Please try again.",
    });
  }
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");

  if (pathname === "/api/generate") {
    if (req.method !== "POST") return sendJson(res, 405, { error: "Method not allowed." });
    return handleGenerate(req, res);
  }

  const file = STATIC_FILES[pathname];
  if (file && req.method === "GET") {
    const [name, type] = file;
    res.writeHead(200, { "Content-Type": type });
    return fs.createReadStream(path.join(__dirname, name)).pipe(res);
  }

  res.writeHead(404, { "Content-Type": "text/plain" });
  res.end("Not found");
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `Port ${PORT} is already in use. Another copy of the server may be running ` +
      `(open http://localhost:${PORT}), or set a different PORT in .env.`
    );
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Quiz generator running at http://localhost:${PORT}  (model: ${MODEL})`);
});
