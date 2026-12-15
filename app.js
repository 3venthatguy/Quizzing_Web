"use strict";

/* ------------------------------------------------------------------ *
 *  LLM integration
 * ------------------------------------------------------------------ */

/**
 * Asks the local server (server.js) to generate questions with Gemini.
 * The prompt and the API key live on the server; the browser only sends
 * the topics and the count.
 * Returns an array of { concept, question, hint, parts: [{ prompt, answer }], explanation }.
 */
async function generateQuestions(topics, count) {
  const res = await fetch("/api/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topics, count }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new UserFacingError(data.error || "Couldn't generate the quiz. Please try again.");
  }
  return parseQuestions(data.questions);
}

class UserFacingError extends Error {}

/**
 * Parses and validates LLM output into a clean array of questions.
 * Accepts a JSON string (optionally wrapped in ``` fences) or an array.
 */
function parseQuestions(raw) {
  let data = raw;
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    data = JSON.parse(cleaned);
  }
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("Expected a non-empty array of questions.");
  }

  const str = (v) => (typeof v === "string" ? v.trim() : "");

  return data.map((item, i) => {
    if (!item || !str(item.question)) {
      throw new Error(`Question ${i + 1} has no question text.`);
    }

    let parts = Array.isArray(item.parts)
      ? item.parts
          .filter((p) => p && str(p.answer))
          .map((p) => ({ prompt: str(p.prompt), answer: str(p.answer) }))
      : [];
    // Fall back to an old-style single top-level answer.
    if (parts.length === 0 && str(item.answer)) {
      parts = [{ prompt: "", answer: str(item.answer) }];
    }
    if (parts.length === 0) {
      throw new Error(`Question ${i + 1} has no answer.`);
    }

    return {
      concept: str(item.concept),
      question: str(item.question),
      hint: str(item.hint),
      parts,
      explanation: str(item.explanation),
    };
  });
}

/* ------------------------------------------------------------------ *
 *  State
 * ------------------------------------------------------------------ */

const state = {
  questions: [],
  // per question: { userAnswers: string[], hintShown, answerRevealed, explanationShown }
  progress: [],
  index: 0,
};

/* ------------------------------------------------------------------ *
 *  DOM
 * ------------------------------------------------------------------ */

const $ = (id) => document.getElementById(id);

const el = {
  setupView: $("setup-view"),
  loadingView: $("loading-view"),
  quizView: $("quiz-view"),
  doneView: $("done-view"),

  setupForm: $("setup-form"),
  topics: $("topics"),
  count: $("count"),
  generateBtn: $("generate-btn"),
  setupError: $("setup-error"),

  progress: $("progress"),
  concept: $("concept"),
  question: $("question"),
  parts: $("parts"),
  hintBtn: $("hint-btn"),
  revealBtn: $("reveal-btn"),
  hintPanel: $("hint-panel"),
  hintText: $("hint-text"),
  explainBlock: $("explain-block"),
  explainBtn: $("explain-btn"),
  explanationPanel: $("explanation-panel"),
  explanationText: $("explanation-text"),
  prevBtn: $("prev-btn"),
  nextBtn: $("next-btn"),

  reviewBtn: $("review-btn"),
  newBtn: $("new-btn"),
};

function showView(name) {
  el.setupView.hidden = name !== "setup";
  el.loadingView.hidden = name !== "loading";
  el.quizView.hidden = name !== "quiz";
  el.doneView.hidden = name !== "done";
  window.scrollTo(0, 0);
}

/* ------------------------------------------------------------------ *
 *  Setup
 * ------------------------------------------------------------------ */

function updateGenerateState() {
  el.generateBtn.disabled = el.topics.value.trim() === "";
}

function readCount() {
  const n = parseInt(el.count.value, 10);
  if (Number.isNaN(n)) return 5;
  return Math.min(50, Math.max(1, n));
}

async function handleGenerate(e) {
  e.preventDefault();
  const topics = el.topics.value.trim();
  if (!topics) return;

  const count = readCount();
  el.count.value = count;
  el.setupError.hidden = true;
  showView("loading");

  try {
    const questions = await generateQuestions(topics, count);
    state.questions = questions;
    state.progress = questions.map((q) => ({
      userAnswers: q.parts.map(() => ""),
      hintShown: false,
      answerRevealed: false,
      explanationShown: false,
    }));
    state.index = 0;
    renderQuestion();
    showView("quiz");
    focusFirstAnswer();
  } catch (err) {
    console.error(err);
    el.setupError.textContent =
      err instanceof UserFacingError
        ? err.message
        : location.protocol === "file:"
          ? "Start the server with \"npm start\" and open http://localhost:3000."
          : "Couldn't generate the quiz. Please try again.";
    el.setupError.hidden = false;
    showView("setup");
  } finally {
    updateGenerateState();
  }
}

/* ------------------------------------------------------------------ *
 *  Quiz
 * ------------------------------------------------------------------ */

function current() {
  return { q: state.questions[state.index], p: state.progress[state.index] };
}

function allFilled(p) {
  return p.userAnswers.every((a) => a.trim() !== "");
}

/** Builds one answer box (plus its hidden answer panel) per part. */
function renderParts(q, p) {
  el.parts.replaceChildren();
  const multi = q.parts.length > 1;

  q.parts.forEach((part, k) => {
    const wrap = document.createElement("div");
    wrap.className = "part";

    const id = `part-${k}`;
    const textarea = document.createElement("textarea");
    textarea.id = id;
    textarea.rows = 3;
    textarea.dataset.part = String(k);
    textarea.value = p.userAnswers[k];

    const label = document.createElement("label");
    label.htmlFor = id;
    if (multi || part.prompt) {
      label.className = "part-label";
      if (multi) {
        const marker = document.createElement("span");
        marker.className = "part-marker";
        marker.textContent = `(${String.fromCharCode(97 + k)})`;
        label.append(marker);
      }
      const text = document.createElement("span");
      text.textContent = part.prompt || "Your answer";
      label.append(text);
      textarea.placeholder = "Your answer";
    } else {
      label.className = "sr-only";
      label.textContent = "Your answer";
      textarea.placeholder = "Your answer";
    }

    const answer = document.createElement("div");
    answer.className = "panel panel-answer part-answer";
    answer.dataset.answer = String(k);
    const answerLabel = document.createElement("span");
    answerLabel.className = "panel-label";
    answerLabel.textContent = "Answer";
    const answerText = document.createElement("p");
    answerText.textContent = part.answer;
    answer.append(answerLabel, answerText);

    wrap.append(label, textarea, answer);
    el.parts.append(wrap);
  });
}

function renderQuestion() {
  const { q, p } = current();
  const total = state.questions.length;
  const isLast = state.index === total - 1;

  el.progress.textContent = `Question ${state.index + 1} of ${total}`;
  el.concept.textContent = q.concept;
  el.concept.hidden = !q.concept;
  el.question.textContent = q.question;

  renderParts(q, p);

  el.hintText.textContent = q.hint;
  el.hintBtn.hidden = !q.hint;
  el.explanationText.textContent = q.explanation;

  el.prevBtn.hidden = state.index === 0;
  el.nextBtn.innerHTML = isLast ? "Finish" : "Next &rarr;";

  renderControls();
}

function renderControls() {
  const { q, p } = current();

  el.hintPanel.hidden = !p.hintShown;
  el.hintBtn.textContent = p.hintShown ? "Hide hint" : "Show hint";

  el.revealBtn.hidden = p.answerRevealed;
  el.revealBtn.disabled = !allFilled(p);
  el.revealBtn.textContent = q.parts.length > 1 ? "Reveal answers" : "Reveal answer";

  for (const panel of el.parts.querySelectorAll("[data-answer]")) {
    panel.hidden = !p.answerRevealed;
  }

  el.explainBlock.hidden = !p.answerRevealed || !q.explanation;
  el.explanationPanel.hidden = !p.explanationShown;
  el.explainBtn.textContent = p.explanationShown ? "Hide explanation" : "Show explanation";

  el.nextBtn.disabled = !p.answerRevealed;
}

function focusFirstAnswer() {
  const first = el.parts.querySelector("textarea");
  if (first && !current().p.answerRevealed) first.focus();
}

function goTo(i) {
  state.index = i;
  renderQuestion();
  window.scrollTo(0, 0);
  focusFirstAnswer();
}

/* ------------------------------------------------------------------ *
 *  Events
 * ------------------------------------------------------------------ */

el.topics.addEventListener("input", updateGenerateState);
el.setupForm.addEventListener("submit", handleGenerate);

el.parts.addEventListener("input", (e) => {
  const k = e.target.dataset.part;
  if (k === undefined) return;
  const { p } = current();
  p.userAnswers[Number(k)] = e.target.value;
  el.revealBtn.disabled = !allFilled(p);
});

el.hintBtn.addEventListener("click", () => {
  const { p } = current();
  p.hintShown = !p.hintShown;
  renderControls();
});

el.revealBtn.addEventListener("click", () => {
  const { p } = current();
  if (!allFilled(p)) return;
  p.answerRevealed = true;
  renderControls();
  el.nextBtn.focus();
});

el.explainBtn.addEventListener("click", () => {
  const { p } = current();
  p.explanationShown = !p.explanationShown;
  renderControls();
});

el.prevBtn.addEventListener("click", () => {
  if (state.index > 0) goTo(state.index - 1);
});

el.nextBtn.addEventListener("click", () => {
  if (!current().p.answerRevealed) return;
  if (state.index < state.questions.length - 1) {
    goTo(state.index + 1);
  } else {
    showView("done");
  }
});

el.reviewBtn.addEventListener("click", () => {
  state.index = 0;
  renderQuestion();
  showView("quiz");
});

el.newBtn.addEventListener("click", () => {
  state.questions = [];
  state.progress = [];
  state.index = 0;
  el.setupError.hidden = true;
  updateGenerateState();
  showView("setup");
  el.topics.focus();
});

updateGenerateState();
