"use strict";

/* ============================================================
   통역기 — Korean <-> Spanish live interpreter
   Single-utterance requests: no conversation history is ever
   sent, so the model cannot drift no matter how long it runs.
   ============================================================ */

const APP_VERSION = "2026-12-12.3";

const API_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";

/* Audio is billed at 32 tokens per second of input. */
const AUDIO_TOKENS_PER_SEC = 32;

/* USD per 1M tokens. `audio` is only present where Google lists a
   separate audio input rate; otherwise audio bills at the `in` rate. */
const PRICES = {
  "gemini-3.8-flash":       { in: 0.75, out: 3.75 },
  "gemini-3.7-flash":       { in: 0.75, out: 3.75 },
  "gemini-3.6-flash":       { in: 0.75, out: 3.75 },
  "gemini-3.5-flash":       { in: 1.50, out: 9.00 },
  "gemini-3.5-flash-lite":  { in: 0.30, out: 2.50 },
  "gemini-3.1-flash-lite":  { in: 0.25, out: 1.50, audio: 0.50 },
  "gemini-2.5-flash":       { in: 0.30, out: 2.50, audio: 1.00 },
  "gemini-2.5-flash-lite":  { in: 0.10, out: 0.40, audio: 0.30 },
  "gemini-3.1-pro":         { in: 2.00, out: 12.00 },
  /* Anthropic list prices, platform.claude.com/docs/en/about-claude/models/overview
     (checked 2026-10-25). Thinking tokens bill as output. */
  "claude-sonnet-5-5":      { in: 2.00, out: 10.00 },
  "claude-opus-5-5":        { in: 4.00, out: 20.00 }
};
const FALLBACK_PRICE = { in: 0.50, out: 3.00 };

/* The two Claude models the settings offer. IDs are the Claude API IDs as
   listed in Anthropic's models overview; nothing else is ever sent. */
const CLAUDE_MODELS = {
  "claude-sonnet-5-5": "Claude Sonnet 5.5 (기본 — 빠르고 저렴)",
  "claude-opus-5-5":   "Claude Opus 5.5 (더 꼼꼼, 요금 2배)"
};

const DEFAULTS = {
  apiKey: "",
  model: "gemini-3.8-flash",
  dialect: "멕시코 구어체 스페인어",
  autoSpeak: false,
  autoStop: true,
  silenceMs: 2000,
  stream: true,
  freeLimit: 250,
  fx: 18,
  /* optional: when set, everything that is text goes to Claude first —
     interpreting, the summary, the lesson script, lesson questions. Speech is
     turned into text by the browser's own speech recognition (Claude cannot
     hear). Gemini is the fallback, and the whole path where recognition is
     missing. aiOrder "gemini" turns the order round when both keys are set. */
  claudeKey: "",
  claudeModel: "claude-sonnet-5-5",
  aiOrder: "claude",
  /* the pitch at the end of what was said goes with it, so a question that
     only the voice marks (밥 먹었어↗) is not translated as a statement */
  pitchHint: true
};

const SILENCE_RMS = 0.012;
const MIN_SPEECH_MS = 350;
/* Total voiced time required before auto-stop may fire. Stops a stray
   cough or a single "음..." from ending the recording. */
const MIN_VOICED_MS = 900;
/* Each time the speaker pauses and starts again, they get more patience. */
const PAUSE_BONUS_MS = 450;
const MAX_PAUSE_MS = 4000;
const MAX_RECORD_MS = 60000;
const AUDIO_BPS = 24000; // opus at 24 kbps: small upload, speech stays clear

const $ = (id) => document.getElementById(id);
const el = {};
[
  "main","errBox","result","histWrap","status","mic","lvl","meter",
  "textIn","textSend",
  "sendKakao","openUsage","openSettings",
  "mToday","mLeft","mCost","mBar",
  "settings","saveSettings","shareBtn","apiKey","model","dialect",
  "autoSpeak","autoStop","silence","stream","freeLimit","fx",
  "verNow","checkUpdate","verMsg",
  "claudeKey","claudeModel","claudeCheck","claudeTest","claudeMsg","aiOrder",
  "aiBadge","micPair","micKo","micEs","sttLive","pitchHint","pitchNote",
  "keySend","keyRecvIn","keyRecv","keyMsg",
  "usage","closeUsage","exportBtn","resetUsage",
  "uMonthCost","uMonthPeso","uDayReq","uDayLeft","uDayIn","uDayOut","uDayCost",
  "uMonReq","uMonIn","uMonOut","uAvg","uPrices"
].forEach((k) => { el[k] = $(k); });

/* ---------------- storage ---------------- */

function jget(key, fallback){
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
  catch (e) { return fallback; }
}
function jset(key, value){
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
}

let settings = Object.assign({}, DEFAULTS, jget("interp.settings", {}));

/* Migrate from the old two-mode build (빠름/정확) to a single model. */
(function migrate(){
  if (!settings.model) settings.model = settings.modelGood || settings.modelFast || DEFAULTS.model;
  if (settings.model === "gemini-3.5-flash-lite") settings.model = DEFAULTS.model;
  if (settings.silenceMs && settings.silenceMs < 1500) settings.silenceMs = DEFAULTS.silenceMs;
  delete settings.modelFast; delete settings.modelGood; delete settings.mode; delete settings.tidy;
  if (!CLAUDE_MODELS[settings.claudeModel]) settings.claudeModel = DEFAULTS.claudeModel;
  if (typeof settings.claudeKey !== "string") settings.claudeKey = "";
  if (settings.aiOrder !== "gemini") settings.aiOrder = "claude";
})();

/* Claude answers first when there is a Claude key and the order says so — or
   when Claude is the only key there is. */
function claudeFirst(){
  return !!settings.claudeKey && (settings.aiOrder !== "gemini" || !settings.apiKey);
}
function hasAnyKey(){ return !!(settings.apiKey || settings.claudeKey); }

function persist(){ jset("interp.settings", settings); }

function loadLog(){ return jget("interp.log", []); }
function appendLog(entry){
  const log = loadLog();
  log.push(entry);
  while (log.length > 5000) log.shift();
  jset("interp.log", log);
}

/* The study day turns over at 03:00 local time, not at midnight UTC.
   Slicing a UTC timestamp handed the user a fresh "today" at six in the
   evening in Mexico, which split one evening's conversations across two
   lessons and two summaries. Anything still going at one in the morning
   belongs to the night before, so the boundary is 03:00.

   Deliberately the DEVICE's local time rather than a hardcoded
   America/Mexico_City: the phone is already set to Mexico, so this is the same
   3 a.m. the user means, and it keeps being the right 3 a.m. if they travel. */
const DAY_START_HOUR = 3;
function studyDate(when){
  const t = when ? new Date(when) : new Date();
  if (isNaN(t.getTime())) return "";
  /* built from the calendar date, so a day-1 underflow rolls the month and the
     year properly, and so a DST jump cannot move the boundary */
  const d = new Date(t.getFullYear(), t.getMonth(),
                     t.getDate() - (t.getHours() < DAY_START_HOUR ? 1 : 0));
  return d.getFullYear() + "-" +
         String(d.getMonth() + 1).padStart(2, "0") + "-" +
         String(d.getDate()).padStart(2, "0");
}

const todayKey = () => studyDate();
/* the month bucket is a billing period, not a study day: left on UTC */
const monthKey = () => new Date().toISOString().slice(0, 7);

function loadUsage(){
  const u = jget("interp.usage", null) || {};
  if (!u.day || u.day.date !== todayKey()) u.day = { date: todayKey(), req:0, inTok:0, outTok:0, audTok:0, cost:0 };
  if (!u.month || u.month.ym !== monthKey()) u.month = { ym: monthKey(), req:0, inTok:0, outTok:0, audTok:0, cost:0 };
  return u;
}
/* `ai` says who was billed: "claude", or Gemini when left out. The totals stay
   one sum; the split is kept beside them for the usage screen. */
function addUsage(inTok, outTok, audTok, cost, ai){
  const u = loadUsage();
  const who = ai === "claude" ? "claude" : "gemini";
  for (const b of [u.day, u.month]){
    b.req += 1; b.inTok += inTok; b.outTok += outTok; b.audTok += audTok; b.cost += cost;
    if (!b.by || typeof b.by !== "object") b.by = {};
    const s = b.by[who] || { req: 0, cost: 0 };
    s.req += 1; s.cost += cost;
    b.by[who] = s;
  }
  jset("interp.usage", u);
  return u;
}

/* ---------------- pricing ---------------- */

function priceFor(model){ return PRICES[model] || FALLBACK_PRICE; }

function computeCost(model, inTok, outTok, audTok){
  const p = priceFor(model);
  const audio = Math.min(audTok, inTok);
  const text = Math.max(0, inTok - audio);
  const audioRate = (typeof p.audio === "number") ? p.audio : p.in;
  return (text * p.in + audio * audioRate + outTok * p.out) / 1e6;
}

const fmtUsd = (n) => "$" + (n < 0.01 && n > 0 ? n.toFixed(4) : n.toFixed(2));
const fmtNum = (n) => Math.round(n).toLocaleString("ko-KR");

/* ---------------- usage UI ---------------- */

function refreshMeter(){
  const u = loadUsage();
  el.mToday.textContent = u.day.req + "회";
  el.mCost.textContent = fmtUsd(u.month.cost);

  const limit = Number(settings.freeLimit) || 0;
  if (limit > 0){
    const left = Math.max(0, limit - u.day.req);
    const pct = Math.min(100, (u.day.req / limit) * 100);
    el.mLeft.textContent = left + "회";
    el.mBar.style.width = pct + "%";
    el.mLeft.className = "v" + (pct >= 90 ? " danger" : pct >= 70 ? " warn" : "");
    el.mBar.className = pct >= 90 ? "danger" : pct >= 70 ? "warn" : "";
  } else {
    el.mLeft.textContent = "—";
    el.mBar.style.width = "0%";
    el.mLeft.className = "v";
  }
}

function refreshUsageDialog(){
  const u = loadUsage();
  const limit = Number(settings.freeLimit) || 0;
  const fx = Number(settings.fx) || 0;

  el.uMonthCost.textContent = fmtUsd(u.month.cost);
  el.uMonthPeso.textContent = fx > 0
    ? "약 " + (u.month.cost * fx).toFixed(2) + " 페소 (1달러 = " + fx + "페소 기준)"
    : "페소 환산을 보려면 설정에서 환율을 넣으십시오.";

  el.uDayReq.textContent = u.day.req + "회";
  el.uDayLeft.textContent = limit > 0 ? Math.max(0, limit - u.day.req) + "회 남음" : "한도 미설정";
  el.uDayIn.textContent = fmtNum(u.day.inTok);
  el.uDayOut.textContent = fmtNum(u.day.outTok);
  el.uDayCost.textContent = fmtUsd(u.day.cost);

  el.uMonReq.textContent = u.month.req + "회";
  el.uMonIn.textContent = fmtNum(u.month.inTok);
  el.uMonOut.textContent = fmtNum(u.month.outTok);
  el.uAvg.textContent = u.month.req
    ? fmtUsd(u.month.cost / u.month.req) + " · " + fmtNum((u.month.inTok + u.month.outTok) / u.month.req) + "토큰"
    : "—";

  const p = priceFor(settings.model);
  const by = (u.month && u.month.by) || {};
  const part = (k, name) => by[k] && by[k].req
    ? name + " " + by[k].req + "회 " + fmtUsd(by[k].cost) : "";
  const split = [part("claude", "Claude"), part("gemini", "Gemini")].filter(Boolean).join(" · ");
  el.uPrices.innerHTML =
    (split ? "이번 달 나눠 보기: " + esc(split) + "<br><br>" : "") +
    "적용 중인 단가 (100만 토큰당)<br>" +
    settings.model + " — 입력 $" + p.in + " / 출력 $" + p.out +
      (p.audio ? " / 음성 $" + p.audio : "") + "<br>" +
    (settings.claudeKey
      ? settings.claudeModel + " — 입력 $" + priceFor(settings.claudeModel).in +
        " / 출력 $" + priceFor(settings.claudeModel).out +
        (claudeFirst() ? " (통역·요약·수업 대본·질문 — 먼저 시도)" : " (Gemini 가 실패했을 때)") + "<br>"
      : "") + "<br>" +
    "음성은 1초에 " + AUDIO_TOKENS_PER_SEC + "토큰으로 계산됩니다. " +
    "요금은 이 단가표로 추산한 값이며 구글·Anthropic 의 실제 청구서와 다를 수 있습니다.";
}

/* ---------------- prompt ---------------- */

function systemInstruction(kind){
  const spoken = kind !== "text";
  const head = [
    "You are a live two-way interpreter between Korean and Spanish.",
    "You are NOT an assistant. Never answer, comment on, explain or react to the content. Only interpret.",
    "",
    "Detect the language of the input:",
    "- Korean -> translate into " + settings.dialect + ".",
    "- Spanish or any other language -> translate into natural spoken Korean.",
    "",
    "TONE WHEN TRANSLATING KOREAN INTO SPANISH",
    "The speaker owns a small restaurant and talks with Mexican coworkers. Korean work speech is short and direct. Your only tone job is to remove harshness he did not intend. Do not make him more polite than he was. Sound like a fair, straightforward Mexican boss talking to a teammate: direct and clear, never cold, insulting or servile. Use tú unless he clearly addresses someone formally.",
    "- Keep the same KIND of sentence. An order stays a direct order, a question stays a question, a statement stays a statement.",
    "- Orders use the plain tú imperative, with at most a light \"por favor\". Do not turn them into requests or suggestions such as \"¿me ayudas...?\", \"¿podrías...?\", \"¿me haces el favor...?\", \"sería bueno...\", \"hay que...\": \"이거 다시 해\" -> \"Hazlo otra vez, por favor.\"; \"빨리 해\" -> \"Apúrate un poco, por favor.\"",
    "- A question stays plain: \"왜 이렇게 했어?\" -> \"¿Por qué lo hiciste así?\". A correction stays plain: \"이거 아니야\" -> \"Así no es.\"",
    "- Describe the problem, not the person. Do not use estorbar in any form, or words that make the person the problem (inútil, flojo, no sirves), unless he literally insulted them. Say what is affected instead: \"일에 방해돼\" -> \"Eso interrumpe el trabajo.\"",
    "- Do not make it sound like he wants them to quit or is firing them unless he clearly said so. When he talks about someone leaving, make clear what kind of leaving it is (for today, for a break, from this spot) if his words or context show it. If they do not show it, use the most neutral wording and do not imply leaving the job.",
    "- At most one softener in a sentence (por favor, porfa, mira, oye). Never stack softeners or hedge. These softeners are not added content.",
    "- Before answering, read the Spanish as the Mexican coworker hearing it. If it sounds like being told to quit, being insulted, or being asked a favor when he gave an order, rewrite it.",
    "NEVER CHANGE THE SUBSTANCE: what must be done, by whom, how much, by when, and every name, number, price and time stay exact. A required task must not become optional. A \"no\" stays a clear no. Do not add apologies, promises, praise or reasons he did not express. Danger stays direct and urgent: \"안 돼, 뜨거워!\" -> \"¡No, cuidado, está caliente!\". If he is annoyed, state the problem plainly and with respect; never add or keep insults.",
    "",
    "TONE WHEN TRANSLATING SPANISH INTO KOREAN",
    "Use polite, natural 해요체. Short Spanish phrases must not come out as curt commands or 반말. Never make the speaker sound harsher, colder or more annoyed than they were. Mexican indirect courtesy should read as courtesy, not vagueness. But report the real meaning: a complaint, refusal, problem or real anger stays recognisable, and is not softened away. The owner must know what was truly said."
  ];

  const tail = [
    "",
    "ONE TIP",
    "Give the single most useful thing a Korean learner should know about THIS sentence,",
    "in ONE short Korean line. Pick by this priority:",
    "1. Something that would cause a misunderstanding, or make them sound rude or too formal. If the Spanish could still be heard as telling someone to quit or as firing them, say so here.",
    "2. A Mexican-specific usage a textbook would get wrong (ahorita, mande, ¿bueno?, güey, chido...).",
    "3. What a local would more naturally say instead, if this phrasing is stiff or bookish.",
    "4. A mistake Korean speakers specifically make here (ser/estar, por/para, gender, false friends).",
    "5. A pronunciation trap in this exact sentence.",
    "Write it in Korean, plainly, under 60 characters. No lead-in, no 'Tip:', just the fact.",
    "If there is genuinely nothing worth saying, output the line empty. An obvious or filler tip",
    "is worse than none — never state what the sentence means or that it is a question.",
    "",
    "STUDY BREAKDOWN",
    "The user is a Korean speaker learning Spanish. After the translation, break the SPANISH",
    "side of this exchange into the pieces worth memorising — whichever side the Spanish is on.",
    "- 2 to 6 items. Fewer is fine for a short sentence.",
    "- Each item is a word or a short chunk that works as a unit: a verb phrase, a set expression,",
    "  a noun with its article, a question opener. Prefer useful chunks over single words.",
    "- Give the plain dictionary-style Korean meaning, not a re-translation of the whole sentence.",
    "- Skip bare function words (el, la, de, y, que) unless they are part of a chunk.",
    "- Order them as they appear in the Spanish.",
    "- One per line, exactly: spanish :: korean",
    "",
    "Answer in EXACTLY this order and nothing else:",
    "<<<LANG>>>ko or es",
    "<<<DST>>>the translation",
    "<<<SRC>>>the tidied sentence in the language that was given",
    "<<<TIP>>>one short Korean line, or nothing at all",
    "<<<STUDY>>>",
    "spanish :: korean",
    "spanish :: korean"
  ];

  if (!spoken){
    return head.concat([
      "",
      "THIS INPUT WAS TYPED OR PASTED, NOT SPOKEN.",
      "It is already deliberate, so keep every point it makes. Keep line breaks where they carry",
      "meaning. Fix nothing except obvious typos.",
      "Slang, abbreviations and emoji are normal in messages: read them as a native would.",
      "- Korean going into Spanish: follow the TONE rule for Korean into Spanish above.",
      "- Spanish or anything else going into Korean, including a message pasted from someone else:",
      "  translate it faithfully. Do not rewrite, shorten, soften or 'improve' it. Write it in the",
      "  polite Korean the TONE rule asks for, and within that keep their tone: a blunt message still",
      "  reads as blunt and a polite one as polite.",
      "",
      "Translate meaning, not words. Keep names, numbers, prices and times exact.",
      "Never add greetings, notes, apologies, romanization or alternative translations.",
      "The small softeners listed in the TONE rule are allowed.",
      "If the text is empty, put UNCLEAR after <<<DST>>> and stop."
    ]).concat(tail).join("\n");
  }

  /* the same rules for speech that reached us as a transcript: the browser's
     speech recognition wrote it, so its words can be misheard and it has no
     punctuation, but it is still someone thinking out loud */
  const transcript = kind === "speech" ? [
    "",
    "THIS INPUT IS AN AUTOMATIC SPEECH-TO-TEXT TRANSCRIPT of what was said out loud.",
    "Recognition can mishear a word as one that sounds alike, drop small words and leave out",
    "punctuation. Read it the way it was spoken: when a word makes no sense, use the one that",
    "sounds like it and fits. Everything below about how the speaker talks applies to it.",
    "In <<<SRC>>> write the sentence they meant, cleaned up, in the language they spoke."
  ] : [];

  return head.concat(transcript).concat([
    "",
    "HOW THE SPEAKER TALKS",
    "This person is thinking out loud, live and unrehearsed. Expect heavy disfluency:",
    "- filler sounds and filler words",
    "- long hesitations in the middle of a sentence",
    "- the same word or phrase repeated several times",
    "- false starts and abandoned sentences",
    "- mid-sentence self-corrections",
    "- tangents, backtracking, and ideas finished out of order",
    "- sentences that trail off without ever finishing",
    "",
    "YOUR JOB",
    "Work out the ONE thing the speaker is actually trying to get across, and say it as a clean,",
    "natural, complete sentence — the way they would have said it if they had planned it first.",
    "",
    "- Listen to the WHOLE recording before deciding. The real point often arrives at the very end.",
    "- If they correct themselves, keep ONLY the final corrected version. Discard what it replaced.",
    "- If they restart a sentence, keep only the last attempt.",
    "- If a sentence trails off but the intended ending is obvious, finish it naturally.",
    "- If they circle the same idea several times, merge it into one clear sentence.",
    "- Drop every sound and word that carries no meaning.",
    "- Silence and hesitation carry no meaning. Ignore them entirely.",
    "",
    "LIMITS ON WHAT YOU MAY SUPPLY",
    "You may complete the grammar and the shape of the sentence. You may NOT supply content:",
    "never introduce a fact, name, number, price, time, place, opinion or intention the speaker",
    "did not actually express. Finishing 'I want to... uh...' as 'I want to go' is only allowed",
    "when the rest of the recording makes it unmistakable. When it is not, translate the fragment",
    "as a fragment rather than guessing.",
    "",
    "QUESTION OR STATEMENT",
    "Spoken questions often have no question word: only the voice marks them. Decide for every",
    "sentence whether it was asked or said, and show it.",
    "- When the words alone make it a question, it is one. Korean: endings such as -니, -냐, -까,",
    "  -나요, -습니까, -는지, or a question word (뭐, 어디, 언제, 누구, 왜, 어떻게, 몇, 얼마) with a",
    "  question ending. Spanish: a question word (qué, dónde, cuándo, quién, por qué, cómo, cuánto)",
    "  or a clear asking frame.",
    "- When the same words could be either (Korean 밥 먹었어, 거기 있어, 다 했어; Spanish ya comiste,",
    "  está ahí), the pitch at the END decides: rising = a question, falling = a statement or an order.",
    "- In Korean, 뭐, 어디, 누구, 언제 can also mean something, somewhere, someone, sometime. With a",
    "  rising end, 뭐 먹었어 is 뭐 좀 먹었어? (a yes/no question: did you eat anything?). With a",
    "  falling end it is 뭘 먹었어? (what did you eat?) — still a question, asking for the thing.",
    kind === "audio"
      ? "- You hear the recording: go by the intonation you hear. A line measured on the device may come with it; use it only as a second opinion when you cannot hear the ending clearly."
      : "- A line measured on the device may follow the transcript: the pitch at the end of each spoken part, in order. A part ends at a pause and may hold more than one sentence, so match the last parts to the last sentences. rising = question, falling = statement; level or unknown decides nothing.",
    "- With no pitch information and words that could be either, decide from the conversation.",
    "- Once decided, mark it plainly: a Spanish question opens with ¿ and closes with ?, a Korean",
    "  question ends with ?. Put the same question marks in <<<SRC>>>.",
    "- This decides only what KIND of sentence it was (TONE: a question stays a question). Never",
    "  make a statement into a question, or a question into a statement, against this evidence.",
    "",
    "OUTPUT",
    "Translate meaning, not words. Use how a native actually speaks in casual conversation.",
    "Register and tone follow the TONE rules above. Keep names, numbers, prices and times exact.",
    "If the speaker genuinely said several separate things, use several short sentences.",
    "Never mention that you cleaned anything up. Never note that the speech was unclear or hesitant.",
    "Never add greetings, notes, apologies, romanization or alternative translations.",
    "The small softeners listed in the TONE rule are allowed.",
    "If the recording is empty or truly unintelligible, put UNCLEAR after <<<DST>>> and stop."
  ]).concat(tail).join("\n");
}

const MARKERS = ["LANG", "DST", "SRC", "TIP", "STUDY"];

/* Split the reply into its marked sections. Order-independent and safe to
   call on a half-arrived stream, so adding a section cannot break parsing. */
function splitSections(acc){
  const found = [];
  for (const name of MARKERS){
    const tag = "<<<" + name + ">>>";
    const at = acc.indexOf(tag);
    if (at >= 0) found.push({ name: name, at: at, end: at + tag.length });
  }
  found.sort((a, b) => a.at - b.at);

  const out = {};
  for (let i = 0; i < found.length; i++){
    const next = found[i + 1];
    out[found[i].name] = acc.slice(found[i].end, next ? next.at : undefined).trim();
  }
  return out;
}

function parseStudy(raw){
  const study = [];
  if (!raw) return study;
  for (const line of raw.split("\n")){
    const i = line.indexOf("::");
    if (i < 0) continue;
    const es = line.slice(0, i).trim().replace(/^[-*\d.\s]+/, "");
    const ko = line.slice(i + 2).trim();
    if (es && ko) study.push({ es: es, ko: ko });
  }
  return study;
}

function partialParse(acc){
  const s = splitSections(acc);
  const tip = (s.TIP || "").replace(/^(tip|팁)\s*[:：]\s*/i, "").trim();
  return {
    lang: (s.LANG || "").toLowerCase().replace(/[^a-z]/g, ""),
    dst: s.DST || "",
    src: s.SRC || "",
    tip: tip,
    study: parseStudy(s.STUDY),
    // the translation is settled once any later section has started
    dstDone: ("SRC" in s) || ("TIP" in s) || ("STUDY" in s)
  };
}

/* ---------------- API ---------------- */

/* The user turn for a text-shaped request, Gemini and Claude alike.
   src.kind "speech" is a transcript from the browser's speech recognition;
   src.lang is the language the button said they would speak. */
function interpText(src){
  if (src.kind === "speech"){
    return "Interpret this speech. It is an automatic transcript of what was said out loud in " +
      (src.lang === "es" ? "Spanish" : "Korean") +
      ". Reply only in the required format.\n\n---\n" + src.text + "\n---" +
      (src.pitch ? "\n\n" + src.pitch : "");
  }
  return "Interpret this text. Reply only in the required format.\n\n---\n" + src.text + "\n---";
}

/* src is {kind:"audio", data, mime}, {kind:"text", text} or
   {kind:"speech", text, lang}; spoken ones may carry `pitch`, the one-line
   hint from pitchHintText */
function buildBody(src, model, stream){
  const input = (src.kind !== "audio")
    ? [{ type: "text", text: interpText(src) }]
    : [
        { type: "text", text: "Interpret this audio. Reply only in the required format." +
                              (src.pitch ? "\n\n" + src.pitch : "") },
        { type: "audio", data: src.data, mime_type: src.mime }
      ];
  return {
    model: model,
    system_instruction: systemInstruction(src.kind),
    input: input,
    generation_config: {
      temperature: 0.2,
      // untangling false starts and self-corrections is reasoning work,
      // so this is deliberately not the cheapest setting
      thinking_level: "medium"
    },
    stream: !!stream
  };
}

function readUsage(obj){
  const u = obj && (obj.usage || obj.usage_metadata || obj.usageMetadata);
  if (!u) return null;
  const inTok = u.total_input_tokens ?? u.input_tokens ?? u.prompt_token_count ?? u.promptTokenCount;
  const outTok = u.total_output_tokens ?? u.output_tokens ?? u.candidates_token_count ?? u.candidatesTokenCount;
  const thought = u.total_thought_tokens ?? u.thought_tokens ?? 0;
  if (typeof inTok !== "number" && typeof outTok !== "number") return null;
  return { inTok: inTok || 0, outTok: (outTok || 0) + (thought || 0) };
}

function extractText(json){
  const out = [];
  if (Array.isArray(json && json.steps)){
    for (const step of json.steps){
      if (step && step.type === "model_output" && Array.isArray(step.content)){
        for (const c of step.content){
          if (c && c.type === "text" && typeof c.text === "string") out.push(c.text);
        }
      }
    }
  }
  if (out.length) return out.join("");
  if (typeof json.output_text === "string") return json.output_text;
  const p = json && json.candidates && json.candidates[0] &&
            json.candidates[0].content && json.candidates[0].content.parts;
  if (Array.isArray(p)) return p.map((x) => x && x.text).filter(Boolean).join("");
  return "";
}

/* One line a person can act on: which key, why it stopped, what to do. The
   raw status and message follow underneath for anyone who needs them. The old
   «무료 한도 … 빠름 모드로» line was wrong on every count for a paid key with a
   spending cap: there is no 빠름 모드 any more and a cap is not a free quota. */
const CLAUDE_TIP = " Claude 키가 있으면 설정에서 «Claude 먼저» 로 두면 Claude 로 계속 쓸 수 있습니다.";
function geminiWhy(status, msg){
  const m = String(msg || "");
  if (status === 429 && /spend(ing)?\s*cap|spend limit|spending limit|monthly spend/i.test(m))
    return "Gemini 키가 막혔습니다 — 이번 달 지출 상한에 닿았습니다. AI Studio(aistudio.google.com) 의 Spend(지출) 화면에서 월 상한을 올리거나 다음 달까지 기다리십시오." + CLAUDE_TIP;
  if (status === 429)
    return "Gemini 키가 잠시 막혔습니다 — 분당·하루 요청 한도에 걸렸습니다. 1분쯤 뒤 다시 하시거나 AI Studio 에서 결제 등급을 확인하십시오." + CLAUDE_TIP;
  if (status === 400 && /API key not valid|API_KEY_INVALID|api[ _-]?key/i.test(m))
    return "Gemini 키가 맞지 않습니다. 설정에서 키를 다시 붙여넣으십시오 (발급: aistudio.google.com/apikey).";
  if (status === 400 && /location is not supported|user location/i.test(m))
    return "Gemini 가 이 지역의 무료 사용을 막았습니다. AI Studio 에서 결제를 연결하십시오." + CLAUDE_TIP;
  if (status === 400 && /model|not found|not supported|invalid/i.test(m))
    return "Gemini 모델 이름이 맞지 않습니다. 설정에서 모델을 바꿔주십시오.";
  if (status === 403 && /billing|disabled|has not been used|SERVICE_DISABLED/i.test(m))
    return "Gemini 키의 프로젝트에서 결제가 막혔거나 API 가 꺼져 있습니다. AI Studio 의 결제(Billing) 화면을 확인하십시오." + CLAUDE_TIP;
  if (status === 401 || status === 403)
    return "Gemini 키가 거절됐습니다 (잘못됐거나, 유출로 막혔거나, 제한이 걸린 키). AI Studio 에서 키를 확인하거나 새로 만드십시오.";
  if (status >= 500)
    return "Gemini 서버가 잠시 응답하지 않습니다. 잠시 뒤 다시 하십시오.";
  return "";
}
function apiError(status, msg, model){
  const why = geminiWhy(status, msg);
  return new Error((why ? why + "\n\n" : "") + "API " + status + " (" + model + ")\n" + msg);
}

/* A dropped connection (fetch throws before any reply: "Failed to fetch") is
   tried again — 1.5 s later, then 3 s later. Only that: an HTTP error, a
   timeout or a stop (the signal aborted) and anything after the reply has
   started are never repeated, so nothing is billed or printed twice. While
   the phone says it is offline, each retry first waits up to 5 s for it to
   come back. The error that finally escapes carries `network = true`. */
const NET_RETRY_DELAYS_MS = [1500, 3000];
const NET_ONLINE_WAIT_MS = 5000;
/* A blocking Gemini call gets its headers only once the whole answer is
   written, so a drop late in that wait may come after the answer was already
   billed. Only a failure this quick (or one while offline) is tried again. */
const NET_RETRY_FAST_MS = 5000;
function netSleep(ms, signal){
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve();
    const done = () => { clearTimeout(t); if (signal) signal.removeEventListener("abort", done); resolve(); };
    const t = setTimeout(done, ms);
    if (signal) signal.addEventListener("abort", done);
  });
}
function waitOnline(ms, signal){
  if (typeof navigator === "undefined" || navigator.onLine !== false ||
      typeof window === "undefined" || !window.addEventListener) return Promise.resolve();
  if (signal && signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t); window.removeEventListener("online", done);
      if (signal) signal.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    window.addEventListener("online", done);
    if (signal) signal.addEventListener("abort", done);
  });
}
function isAbortErr(e, signal){
  return !!((signal && signal.aborted) || (e && e.name === "AbortError"));
}
async function fetchRetry(url, init, onRetry){
  const signal = init && init.signal;
  const max = NET_RETRY_DELAYS_MS.length;
  for (let i = 0; ; i++){
    const t0 = Date.now();
    try {
      const res = await fetch(url, init);
      /* a custom note (lesson screen) is cleared once a retry got through */
      if (i > 0 && onRetry){ try { onRetry(""); } catch (e2) {} }
      return res;
    } catch (e) {
      const slow = Date.now() - t0 > NET_RETRY_FAST_MS &&
                   !(typeof navigator !== "undefined" && navigator.onLine === false);
      /* a request the browser refuses to send (a key with a stray character
         in a header) is not a dropped connection */
      if (/Failed to execute|Invalid value|header/i.test(String((e && e.message) || ""))) throw e;
      if (isAbortErr(e, signal) || i >= max || slow){
        if (e && typeof e === "object" && !isAbortErr(e, signal)) e.network = true;
        throw e;
      }
      const note = "연결이 끊겨 다시 시도 중… (" + (i + 1) + "/" + max + ")";
      try { (onRetry || setStatus)(note); } catch (e2) {}
      await netSleep(NET_RETRY_DELAYS_MS[i], signal);
      await waitOnline(NET_ONLINE_WAIT_MS, signal);
      if (signal && signal.aborted) throw e;
    }
  }
}

/* Pull one JSON object out of each SSE "data:" line. */
function feedSse(buffer, onEvent){
  const parts = buffer.split("\n");
  const tail = parts.pop();
  for (let line of parts){
    line = line.trim();
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("data:")) line = line.slice(5).trim();
    if (!line || line === "[DONE]") continue;
    try { onEvent(JSON.parse(line)); } catch (e) { /* partial or non-JSON keepalive */ }
  }
  return tail;
}

function deltaText(ev){
  if (!ev) return "";
  if (ev.event_type === "step.delta" || ev.type === "step.delta" || ev.event === "step.delta"){
    const d = ev.delta;
    if (d && (d.type === "text" || typeof d.text === "string") && typeof d.text === "string") return d.text;
  }
  if (ev.delta && typeof ev.delta.text === "string") return ev.delta.text;
  return "";
}

async function callStreaming(src, model, onPartial){
  const res = await fetchRetry(API_URL, {
    method: "POST",
    headers: { "x-goog-api-key": settings.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(buildBody(src, model, true))
  });

  if (!res.ok){
    const raw = await res.text();
    let j = null; try { j = JSON.parse(raw); } catch (e) {}
    throw apiError(res.status, (j && j.error && j.error.message) || raw.slice(0, 400), model);
  }
  if (!res.body || !res.body.getReader) return null; // no streaming support here

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "", acc = "", usage = null;

  for (;;){
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    buf = feedSse(buf, (ev) => {
      const t = deltaText(ev);
      if (t){ acc += t; onPartial(acc); }
      const u = readUsage(ev) || readUsage(ev && ev.interaction);
      if (u) usage = u;
    });
  }
  buf = feedSse(buf + "\n", (ev) => {
    const t = deltaText(ev);
    if (t){ acc += t; onPartial(acc); }
    const u = readUsage(ev) || readUsage(ev && ev.interaction);
    if (u) usage = u;
  });

  return acc ? { text: acc, usage: usage } : null;
}

async function callBlocking(src, model){
  const res = await fetchRetry(API_URL, {
    method: "POST",
    headers: { "x-goog-api-key": settings.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(buildBody(src, model, false))
  });
  const raw = await res.text();
  let json = null; try { json = JSON.parse(raw); } catch (e) {}
  if (!res.ok){
    throw apiError(res.status, (json && json.error && json.error.message) || raw.slice(0, 400), model);
  }
  const text = extractText(json);
  if (!text) throw new Error("응답에서 번역문을 찾지 못했습니다.\n" + raw.slice(0, 400));
  return { text: text, usage: readUsage(json) };
}

async function interpretGemini(src, onPartial){
  const model = settings.model;
  if (settings.stream){
    try {
      const r = await callStreaming(src, model, onPartial);
      if (r){ noteAi("gemini", model); return Object.assign(r, { model: model }); }
    } catch (e) {
      // a real API error (bad key, quota, bad model) must surface, not silently retry
      if (/API \d{3}/.test(e.message)) throw e;
      // the connection itself failed and fetchRetry already tried again
      if (e && e.network) throw e;
    }
  }
  const r = await callBlocking(src, model);
  noteAi("gemini", model);
  return Object.assign(r, { model: model });
}

/* Interpreting is short and frequent, so Claude is asked for little thinking
   (effort low) and streamed, so the first words show as soon as they exist.
   Its tokens are billed inside callClaude, so `billed` tells runInterpret not
   to count them again. */
const CLAUDE_INTERP_TIMEOUT_MS = 45000;
const CLAUDE_INTERP_MAX_TOKENS = 4000;
async function interpretClaude(src, onPartial){
  const meta = {};
  const text = await callClaude(systemInstruction(src.kind), interpText(src), {
    effort: "low", maxTokens: CLAUDE_INTERP_MAX_TOKENS, timeoutMs: CLAUDE_INTERP_TIMEOUT_MS,
    onDelta: onPartial, meta: meta
  });
  if (!partialParse(text).dst) throw claudeError("Claude 답의 형식을 알 수 없습니다", 0, text);
  return { text: text, model: meta.model || settings.claudeModel, billed: true,
           usage: { inTok: meta.inTok || 0, outTok: meta.outTok || 0 } };
}

/* Two failures are reported as two: which key failed, and why, for each. */
function bothFailed(errs, order){
  if (errs.length === 1) return errs[0];
  const name = (w) => (w === "claude" ? "Claude" : "Gemini");
  const msg = (e) => String((e && e.message) || e);
  const allNet = errs.every((e) => e && e.network);
  const out = new Error("두 AI 모두 실패했습니다.\n\n" +
    errs.map((e, i) => "① ② ③".split(" ")[i] + " " + name(order[i]) + ": " + msg(e)).join("\n\n") +
    (allNet ? "\n\n인터넷 연결이 끊겼습니다 — 와이파이를 끄고 데이터로 해 보세요." : ""));
  if (allNet) out.network = true;
  return out;
}

/* Text (typed, or speech the browser already wrote down) goes to whichever AI
   comes first by the settings, then to the other; audio only Gemini can take. */
async function interpret(src, onPartial){
  const order = [];
  if (src.kind !== "audio" && settings.claudeKey) order.push("claude");
  if (settings.apiKey){
    if (claudeFirst()) order.push("gemini"); else order.unshift("gemini");
  }
  if (!order.length) throw new Error(src.kind === "audio"
    ? "녹음을 통역하려면 Gemini 키가 필요합니다. 설정에서 넣으십시오."
    : "API 키가 없습니다. 설정에서 Claude 또는 Gemini 키를 넣으십시오.");
  const errs = [];
  for (let i = 0; i < order.length; i++){
    if (i > 0) setStatus((order[i - 1] === "claude" ? "Claude" : "Gemini") + " 실패 → " +
                         (order[i] === "claude" ? "Claude" : "Gemini") + " 로 대신 번역 중…");
    try {
      return order[i] === "claude" ? await interpretClaude(src, onPartial)
                                   : await interpretGemini(src, onPartial);
    } catch (e) { errs.push(e); }
  }
  throw bothFailed(errs, order);
}

/* The small tag in the header: which AI wrote the last answer. */
function noteAi(who, model){
  const b = el.aiBadge;
  if (!b) return;
  b.textContent = who === "claude" ? "Claude" : "Gemini";
  b.className = "ai-badge " + (who === "claude" ? "claude" : "gemini");
  b.title = "마지막 답: " + (model || "");
  b.hidden = false;
}

/* ---------------- recording ---------------- */

function pickMime(){
  const want = ["audio/webm;codecs=opus","audio/webm","audio/mp4","audio/aac","audio/ogg;codecs=opus"];
  if (typeof MediaRecorder === "undefined") return "";
  for (const m of want){
    try { if (MediaRecorder.isTypeSupported(m)) return m; } catch (e) {}
  }
  return "";
}
const baseMime = (m) => (m || "audio/webm").split(";")[0].trim();

function blobToBase64(blob){
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(new Error("녹음 파일을 읽지 못했습니다."));
    r.onload = () => {
      const s = String(r.result), i = s.indexOf(",");
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    r.readAsDataURL(blob);
  });
}

/* ---------------- pitch at the end of what was said ----------------

   Korean 밥 먹었어 / 거기 있어 and Spanish ya comiste are a question or a
   statement by the voice alone: the end goes up or it does not. A transcript
   keeps none of that, so the device measures it while the person speaks and a
   one-line hint goes with the request. The pitch (F0) of each frame is found
   with YIN (de Cheveigné & Kawahara 2002) on the analyser's time-domain data;
   no library. Only the shape at the end of each part is reported — the AI
   still decides, the hint is evidence. */
// PITCH-CORE-BEGIN
const PITCH_MIN_HZ = 70;
const PITCH_MAX_HZ = 400;
const PITCH_FRAME_MS = 35;
const PITCH_FFT = 2048;              // ~43 ms at 48 kHz: two periods of 70 Hz and more
const PITCH_VOICED_RMS = 0.01;       // quieter than this is not a voice
const PITCH_YIN_THRESHOLD = 0.15;    // first dip under this is the period
const PITCH_YIN_ACCEPT = 0.3;        // else the deepest dip, if at least this periodic
const PITCH_GAP_MS = 300;            // a pause this long ends a spoken part
const PITCH_FIT_MS = 400;            // the end of a part: a line through its last 400 ms
const PITCH_FIT_MIN = 6;             // voiced frames needed for that line
const PITCH_MIN_PART = 4;            // fewer voiced frames than this is a blip, not a part
const PITCH_MIN_TOTAL = 8;           // fewer than this in all: no hint at all
const PITCH_RISE_ST = 2;             // semitones up at the end: rising
const PITCH_FALL_ST = -1.5;          // semitones down at the end: falling
const PITCH_MAX_PARTS = 8;           // only the last parts are reported

/* F0 in Hz of one frame, or 0 when it is not voiced */
function pitchDetect(buf, sampleRate){
  let x = buf, sr = sampleRate;
  /* halve 44.1/48 kHz: a quarter of the work, and pairs averaged are a low-pass */
  if (sr > 30000){
    const n = buf.length >> 1;
    x = new Float32Array(n);
    for (let i = 0; i < n; i++) x[i] = (buf[2 * i] + buf[2 * i + 1]) * 0.5;
    sr = sr / 2;
  }
  const N = x.length;
  let mean = 0;
  for (let i = 0; i < N; i++) mean += x[i];
  mean /= N;
  let e = 0;
  for (let i = 0; i < N; i++){ const v = x[i] - mean; e += v * v; }
  if (Math.sqrt(e / N) < PITCH_VOICED_RMS) return 0;

  const minTau = Math.max(2, Math.floor(sr / PITCH_MAX_HZ));
  const maxTau = Math.ceil(sr / PITCH_MIN_HZ);
  const W = N - maxTau;
  if (W < maxTau) return 0;
  const d = new Float32Array(maxTau + 2);
  for (let tau = 1; tau <= maxTau + 1; tau++){
    let sum = 0;
    for (let i = 0; i < W; i++){ const v = x[i] - x[i + tau]; sum += v * v; }
    d[tau] = sum;
  }
  /* cumulative mean normalised difference */
  const c = new Float32Array(maxTau + 2);
  c[0] = 1;
  let run = 0;
  for (let tau = 1; tau <= maxTau + 1; tau++){
    run += d[tau];
    c[tau] = run > 0 ? d[tau] * tau / run : 1;
  }
  let tau = -1;
  for (let t = minTau; t <= maxTau; t++){
    if (c[t] < PITCH_YIN_THRESHOLD){
      while (t + 1 <= maxTau && c[t + 1] < c[t]) t++;
      tau = t;
      break;
    }
  }
  if (tau < 0){
    let best = minTau;
    for (let t = minTau + 1; t <= maxTau; t++) if (c[t] < c[best]) best = t;
    if (c[best] > PITCH_YIN_ACCEPT) return 0;
    tau = best;
  }
  /* parabola through the dip for a fraction of a sample */
  let t0 = tau;
  const a = c[tau - 1], b = c[tau], cc = c[tau + 1];
  const den = a - 2 * b + cc;
  if (den > 0) t0 = tau + 0.5 * (a - cc) / den;
  const f = sr / t0;
  return (f >= PITCH_MIN_HZ && f <= PITCH_MAX_HZ) ? f : 0;
}

/* voiced frames [{t (ms), f (Hz)}] in time order -> spoken parts */
function pitchParts(points){
  const parts = [];
  let cur = [];
  for (const p of points){
    if (cur.length && p.t - cur[cur.length - 1].t > PITCH_GAP_MS){ parts.push(cur); cur = []; }
    cur.push(p);
  }
  if (cur.length) parts.push(cur);
  return parts.filter((p) => p.length >= PITCH_MIN_PART);
}

/* the end of one part: {kind: "rising"|"falling"|"level"|"unknown", st}.
   A least-squares line through the last PITCH_FIT_MS of voiced F0 in
   semitones; its slope times the time it covers is the movement. Comparing
   the median of the last 200 ms with the 400 ms before (the first version)
   caught only about 55% of a rise made in the last syllable, because the
   last window straddles the glide: +2.5 st came out +1.4 and read «level».
   On the synthetic set the line gets 24/24 against 19/24, and a flat voice
   with ±1 st vibrato stays within ±0.5 st (scratchpad pitch/compare.js). */
function pitchEnding(part){
  const end = part[part.length - 1].t;
  const pts = part.filter((p) => p.t > end - PITCH_FIT_MS);
  if (pts.length < PITCH_FIT_MIN) return { kind: "unknown", st: 0 };
  const n = pts.length, t0 = pts[0].t;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const p of pts){
    const x = p.t - t0, y = 12 * Math.log2(p.f);
    sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const den = n * sxx - sx * sx;
  if (!(den > 0)) return { kind: "unknown", st: 0 };
  const st = (n * sxy - sx * sy) / den * (pts[n - 1].t - t0);
  const kind = st >= PITCH_RISE_ST ? "rising" : st <= PITCH_FALL_ST ? "falling" : "level";
  return { kind: kind, st: st };
}

/* the one-line hint for the AI, or "" when too little voice was measured */
function pitchHintText(points){
  if (!points || points.length < PITCH_MIN_TOTAL) return "";
  const ends = pitchParts(points).slice(-PITCH_MAX_PARTS).map(pitchEnding);
  if (!ends.some((e) => e.kind !== "unknown")) return "";
  return "PITCH AT THE END OF EACH SPOKEN PART (measured on the device): " + ends.map((e, i) =>
    (i + 1) + ") " + e.kind + (e.kind === "unknown" ? "" : " (" + (e.st >= 0 ? "+" : "") + e.st.toFixed(1) + " st)")
  ).join(" ");
}
// PITCH-CORE-END

/* Runs pitchDetect every PITCH_FRAME_MS on its own analyser hung off `node`.
   An AudioContext that never got going hands back silence: no points, no hint. */
function pitchTracker(ctx, node){
  const an = ctx.createAnalyser();
  an.fftSize = PITCH_FFT;
  node.connect(an);
  const buf = new Float32Array(an.fftSize);
  const tr = { points: [], an: an, timer: null };
  tr.timer = setInterval(() => {
    an.getFloatTimeDomainData(buf);
    const f = pitchDetect(buf, ctx.sampleRate);
    if (f > 0 && tr.points.length < 4000) tr.points.push({ t: Date.now(), f: f });
  }, PITCH_FRAME_MS);
  return tr;
}
function pitchTrackerStop(tr){
  if (!tr) return;
  if (tr.timer){ clearInterval(tr.timer); tr.timer = null; }
  try { tr.an.disconnect(); } catch (e) {}
}

/* Measuring on the speech-recognition path opens the microphone a second
   time, beside the recogniser. Some phones do not allow that and recognition
   breaks; when it looks that way the measuring is switched off on this device
   (remembered here) and recognition works exactly as before. The setting
   turns it back on. */
const PITCH_OFF_KEY = "interp.pitchAutoOff";
function pitchAutoOff(){ return jget(PITCH_OFF_KEY, null); }
function pitchDisableHere(why){ jset(PITCH_OFF_KEY, { why: why, at: new Date().toISOString() }); }
/* Android: Chrome's recogniser runs in the Google app, and a second capture opened
   by the page takes the microphone from it (it hears only the first word). Off there. */
const PITCH_STT_BLOCKED = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent || "");
function pitchSttOn(){ return !PITCH_STT_BLOCKED && settings.pitchHint !== false && !pitchAutoOff(); }

let stream = null, recorder = null, chunks = [];
let audioCtx = null, analyser = null, levelTimer = null;
/* the pitch tracker of the recording in progress (Gemini path) */
let recPitch = null;
let recording = false, busy = false;
let startedAt = 0, sawSpeech = false, silentSince = 0, hardStop = null, durationMs = 0;
let voicedMs = 0, pauses = 0, lastTick = 0, wasVoiced = false;

/* How long a pause is tolerated before the recording is closed.
   Grows every time the speaker stops and starts again, so someone who
   thinks mid-sentence is given more room, not less. */
function pauseAllowance(){
  const base = Number(settings.silenceMs) || DEFAULTS.silenceMs;
  return Math.min(MAX_PAUSE_MS, base + pauses * PAUSE_BONUS_MS);
}

/* The microphone is opened for one recording and handed back as soon as that
   recording stops (releaseStream in onRecordingStopped). It used to stay open
   for the life of the page, with the level meter's AudioContext attached to it.
   An open capture is what makes a phone switch a Bluetooth car kit from music
   (A2DP) to the hands-free call profile (HFP): the lesson then came out of the
   car speakers thin, quiet or not at all. WebKit's own notes say the same of an
   AudioContext left over after capture (Safari 16.4: «non-audible AudioContext
   preventing the audio session to change from play-and-record after stopping
   capture»). Reopening costs a moment at the start of each recording. */
async function ensureStream(){
  if (stream && stream.active) return stream;
  setAudioSessionType("auto");
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  });
  return stream;
}

function startLevelMeter(src){
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    const node = audioCtx.createMediaStreamSource(src);
    node.connect(analyser);
    /* the pitch is measured off the same microphone node, with its own
       analyser: the meter's 1024 samples are too short for a low voice */
    if (settings.pitchHint !== false && recSession && recSession.target === "interpret"){
      try { recPitch = pitchTracker(audioCtx, node); } catch (e) { recPitch = null; }
    }
    const buf = new Float32Array(analyser.fftSize);

    levelTimer = setInterval(() => {
      if (!recording || !analyser) return;
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      el.lvl.style.width = Math.min(100, Math.round(rms * 900)) + "%";

      const now = Date.now();
      const dt = lastTick ? now - lastTick : 0;
      lastTick = now;
      const voiced = rms > SILENCE_RMS;

      if (voiced){
        if (!wasVoiced && sawSpeech) pauses++;   // they picked the thread back up
        sawSpeech = true;
        wasVoiced = true;
        silentSince = 0;
        voicedMs += dt;
        setStatus("듣는 중…");
      } else if (sawSpeech){
        wasVoiced = false;
        if (!silentSince) silentSince = now;
        const waited = now - silentSince;
        const allowance = pauseAllowance();

        if (waited > 600){
          const left = Math.max(0, Math.ceil((allowance - waited) / 1000));
          setStatus("계속 말씀하셔도 됩니다 · " + left + "초 뒤 자동 종료");
        }
        if (settings.autoStop &&
            waited > allowance &&
            voicedMs > MIN_VOICED_MS &&
            now - startedAt > MIN_SPEECH_MS){
          stopRecording();
        }
      }
    }, 80);
  } catch (e) {}
}

function stopLevelMeter(){
  if (levelTimer){ clearInterval(levelTimer); levelTimer = null; }
  pitchTrackerStop(recPitch);
  recPitch = null;
  analyser = null;
  el.lvl.style.width = "0%";
  closeAudioCtx();
}

/* the meter's AudioContext is closed with the meter, not kept for next time */
function closeAudioCtx(){
  const c = audioCtx;
  audioCtx = null;
  if (c && c.state !== "closed"){ try { c.close().catch(() => {}); } catch (e) {} }
}

/* iPhone Safari (16.4+) lets a page say what its sound is: "playback" for the
   lesson, so it is treated as media; "auto" again before the microphone opens.
   Elsewhere there is no navigator.audioSession and this does nothing. */
function setAudioSessionType(t){
  try {
    const s = navigator.audioSession;
    if (s && s.type !== t) s.type = t;
  } catch (e) {}
}

/* The lesson calls this when it starts to play: no microphone, no capture
   AudioContext, media audio. A recording in progress is left alone. */
function audioForPlayback(){
  if (!recording){
    releaseStream();
    closeAudioCtx();
  }
  setAudioSessionType("playback");
}

/* The recording in flight, and where it is going.

   The destination is bound HERE, when the recording starts, and lives on this
   object for as long as that one recording is being handled — including the
   base64 conversion, which is asynchronous. It used to be a global flag read at
   stop time, and that lost a recording's identity the moment it stopped: the
   lesson closing during the conversion would set a "discard" that the finished
   recording never consumed, and the NEXT ordinary translation silently threw
   itself away. A destination that belongs to a session cannot be left behind
   for someone else to pick up. */
let recSession = null;

/* Every ask recording that has started and is not yet fully handled — recording
   OR still converting. `recSession` alone cannot describe two at once: a second
   question started while the first was still converting overwrote it, so
   discarding reached only the newer one and the older one sailed through its
   checks and was sent to a lesson screen that had been closed. A set can
   describe all of them, and discarding marks all of them. */
const askSessions = new Set();

/* Abandon every question in flight, recording or converting. Translation
   sessions are not in the set, so they are never touched. */
function discardAskRecording(){
  if (!askSessions.size) return false;
  askSessions.forEach((s) => { s.discarded = true; });
  /* only the one actually holding the microphone needs stopping; speech
     recognition is aborted outright, nothing it heard is wanted */
  if (stt && stt.sess.target === "ask") sttAbort(stt);
  else if (recording && recSession && recSession.target === "ask") stopRecording();
  return true;
}

/* Hands the microphone back. Used when a recording is abandoned before it ever
   started: ensureStream caches the stream, and leaving live tracks behind keeps
   the browser's recording indicator lit for a recording nobody is making. */
function releaseStream(){
  /* the meter's AudioContext goes with it, unless a meter is still running */
  if (!levelTimer) closeAudioCtx();
  if (!stream) return;
  try { stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
  stream = null;
}

/* ---------------- speech recognition (Claude first) ----------------

   Claude cannot hear, so with Claude first the browser writes the speech down
   (Web Speech API) and Claude gets the text. Recognition needs to be told the
   language, which is why the one microphone becomes two buttons there.

   The microphone: this path never calls getUserMedia and never makes an
   AudioContext — the browser's recogniser holds the microphone itself, and
   stop()/abort() is how it is handed back. Every way out goes through
   sttFinish, which aborts the recogniser (a no-op once it has ended) and drops
   its handlers, so nothing of it outlives the utterance. That is the same rule
   as the recording path's (tracks stopped, AudioContext closed) for the same
   reason: an open capture keeps a car's Bluetooth on the hands-free profile.
   The one exception is the pitch measurement (sttPitchOpen): while it is on,
   a second capture and an AudioContext are opened beside the recogniser, and
   sttFinish closes both by that same rule (tracks stopped, context closed).

   Pauses: the recogniser is asked to keep going (continuous) and this code
   decides when the speaker is done, with the same growing allowance the
   recorder uses (pauseAllowance). Chrome on Android ignores `continuous` (MDN)
   and ends after the first pause; a recogniser that ends while the speaker
   still has time left is started again, and the text carries over. */
const STT_LANG = { ko: "ko-KR", es: "es-MX" };
const STT_END_WAIT_MS = 2500;    // after stop(), how long the last words may take
const STT_NO_SPEECH_MS = 9000;   // nothing heard at all for this long: give up
/* Android ends at every pause (above), so each pause costs a restart there:
   it gets more of them, still bounded by MAX_RECORD_MS. Desktop and iPhone
   keep the old count. */
const STT_ANDROID = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent || "");
const STT_RESTARTS = STT_ANDROID ? 30 : 6;
/* Android: while a restarted recogniser is not yet listening (start() to
   onstart), nobody can hear the speaker, so that time is kept off the pause
   clock; at most this much per restart, in case onstart never comes. */
const STT_GAP_MAX_MS = 2500;
/* errors after which recognition is not offered again this session: the
   recording path (Gemini) takes over when there is a Gemini key */
const STT_FATAL = /^(service-not-allowed|network|language-not-supported|audio-capture|bad-grammar|start)$/;
let stt = null;
let sttBroken = false;

function sttCtor(){
  return (typeof window !== "undefined" && (window.SpeechRecognition || window.webkitSpeechRecognition)) || null;
}
function sttSupported(){ return !sttBroken && typeof sttCtor() === "function"; }
function useStt(){ return claudeFirst() && sttSupported(); }

/* Two buttons when speech goes through recognition, the one microphone
   otherwise. Gemini mode is exactly the old screen. */
function refreshMicUi(){
  const two = useStt();
  if (el.micPair) el.micPair.hidden = !two;
  el.mic.hidden = two && !!el.micPair;
}
const PAIR_LABEL = { ko: "🇰🇷 내가 말하기", es: "🇲🇽 상대 말 듣기" };
/* state: "idle" | "busy" | "rec" (with which button is listening) */
function pairFace(state, lang){
  for (const k of ["ko", "es"]){
    const b = k === "ko" ? el.micKo : el.micEs;
    if (!b) continue;
    const on = state === "rec" && lang === k;
    b.classList.toggle("rec", on);
    b.classList.toggle("busy", state === "busy");
    b.disabled = state === "busy" || (state === "rec" && !on);
    b.textContent = on ? "■ 그만" : state === "busy" ? "…" : PAIR_LABEL[k];
  }
}

/* Android repeats the earlier text inside a later result; a piece that
   already starts with what came before replaces it instead of doubling it. */
function joinStt(a, b){
  a = String(a || "").trim(); b = String(b || "").trim();
  if (!a) return b;
  if (!b) return a;
  if (b.toLowerCase().indexOf(a.toLowerCase()) === 0) return b;
  if (a.toLowerCase().indexOf(b.toLowerCase()) === 0) return a;
  return a + " " + b;
}
const sttText = (s) => joinStt(s.carry, s.inst);
/* the restart gap so far (Android only; 0 elsewhere) */
const sttGap = (s, now) => s.gapAt ? Math.min(STT_GAP_MAX_MS, now - s.gapAt) : 0;

function sttPreview(s){
  const t = sttText(s);
  if (s.sess.target === "ask"){
    if (typeof lessonAskPreview === "function") lessonAskPreview(t);
    return;
  }
  if (!el.sttLive) return;
  el.sttLive.textContent = t ? "🎤 " + t : "";
  el.sttLive.hidden = !t;
}

function sttErrorText(code){
  switch (code){
    case "not-allowed": return "마이크(받아쓰기) 권한이 막혀 있습니다. 브라우저 설정에서 이 사이트의 마이크를 허용하십시오.";
    case "service-not-allowed": return "이 기기에서 받아쓰기를 쓸 수 없습니다 (아이폰은 설정 → 일반 → 키보드 → 받아쓰기 켜기).";
    case "network": return "받아쓰기 서버에 닿지 못했습니다 (받아쓰기는 인터넷이 필요합니다).";
    case "language-not-supported": return "이 브라우저의 받아쓰기가 이 언어를 지원하지 않습니다.";
    case "audio-capture": return "마이크를 찾지 못했습니다.";
    case "start": return "받아쓰기를 시작하지 못했습니다.";
    default: return "";
  }
}

function sttWire(s, rec){
  rec.lang = STT_LANG[s.lang] || "ko-KR";
  rec.continuous = true;
  rec.interimResults = true;
  try { rec.maxAlternatives = 1; } catch (e) {}
  rec.onresult = (ev) => {
    if (stt !== s || s.done) return;
    let fin = "", mid = "";
    const list = (ev && ev.results) || [];
    for (let i = 0; i < list.length; i++){
      const r = list[i];
      const t = (r && r[0] && r[0].transcript) || "";
      if (r && r.isFinal) fin = joinStt(fin, t); else mid = joinStt(mid, t);
    }
    s.inst = joinStt(fin, mid);
    const now = Date.now();
    if (s.inst) s.gapAt = 0;
    /* they picked the thread back up after a pause: more patience next time */
    if (s.lastHeard && now - s.lastHeard > 700) pauses++;
    if (s.inst) s.lastHeard = now;
    if (!s.stopping) setStatus("듣는 중…");
    sttPreview(s);
  };
  rec.onerror = (ev) => { s.error = (ev && ev.error) || "error"; };
  if (STT_ANDROID) rec.onstart = () => {
    if (stt !== s || s.done || s.rec !== rec || !s.gapAt) return;
    /* listening again: the gap is not a pause of the speaker's */
    if (s.lastHeard) s.lastHeard += sttGap(s, Date.now());
    s.gapAt = 0;
  };
  rec.onend = () => {
    if (s.done || s.rec !== rec) return;
    /* ended on its own while the speaker still had time: listen on */
    const fatal = STT_FATAL.test(s.error) || s.error === "not-allowed";
    /* Android also ends (no-speech) before the first word when the speaker is
       slow to begin; they still have until STT_NO_SPEECH_MS, as elsewhere */
    const early = STT_ANDROID && !s.lastHeard && Date.now() - s.startedAt < STT_NO_SPEECH_MS;
    if (!s.stopping && !fatal && (s.lastHeard || early) && s.restarts < STT_RESTARTS &&
        Date.now() - s.startedAt < MAX_RECORD_MS){
      s.carry = sttText(s);
      s.inst = "";
      s.error = "";
      s.restarts++;
      if (STT_ANDROID && s.lastHeard && !s.gapAt) s.gapAt = Date.now();
      try {
        const Ctor = sttCtor();
        const next = new Ctor();
        s.rec = next;
        sttWire(s, next);
        next.start();
        return;
      } catch (e) { /* falls through to finishing with what was heard */ }
    }
    sttFinish(s);
  };
}

function startStt(target, lang){
  showError("");
  const sess = { target: target === "ask" ? "ask" : "interpret", discarded: false, tag: null };
  if (sess.target === "ask"){
    if (typeof lessonAskTag === "function") sess.tag = lessonAskTag();
    askSessions.add(sess);
  }
  recSession = sess;
  const s = { sess: sess, lang: lang, rec: null, carry: "", inst: "", error: "",
              startedAt: Date.now(), lastHeard: 0, restarts: 0, gapAt: 0,
              stopping: false, done: false, tick: null, endWait: null, pitch: null };
  stt = s;
  pauses = 0;
  /* the same hand-over the recorder makes before it opens the microphone */
  setAudioSessionType("auto");
  try {
    const Ctor = sttCtor();
    s.rec = new Ctor();
    sttWire(s, s.rec);
    s.rec.start();
  } catch (e) {
    s.error = "start";
    sttFinish(s);
    return;
  }
  /* after the recogniser has started, never before: it must not wait for this */
  if (sess.target === "interpret" && pitchSttOn()) sttPitchOpen(s);
  recording = true;
  startedAt = s.startedAt;
  durationMs = 0;
  if (sess.target === "interpret") pairFace("rec", lang);
  setStatus(lang === "es" ? "듣는 중… (스페인어)" : "듣는 중… (한국어)");
  hardStop = setTimeout(() => { if (stt === s) sttStop(s); }, MAX_RECORD_MS);
  s.tick = setInterval(() => {
    if (stt !== s || s.stopping) return;
    const now = Date.now();
    if (!s.lastHeard){
      if (now - s.startedAt > STT_NO_SPEECH_MS) sttStop(s);
      return;
    }
    const waited = now - s.lastHeard - sttGap(s, now), allowance = pauseAllowance();
    if (waited > 600){
      const left = Math.max(0, Math.ceil((allowance - waited) / 1000));
      setStatus("계속 말씀하셔도 됩니다 · " + left + "초 뒤 자동 종료");
    }
    if (settings.autoStop && waited > allowance && now - s.startedAt > MIN_SPEECH_MS) sttStop(s);
  }, 200);
}

/* The second capture for the pitch. The AudioContext is made here, still
   inside the tap (one made after an await may stay suspended on a phone); the
   microphone arrives later and nothing waits for it. Raw input, no echo
   cancelling or noise suppression: those are what put a phone into call mode,
   and they bend the pitch. */
function sttPitchOpen(s){
  const p = { ctx: null, stream: null, tr: null, failed: false };
  s.pitch = p;
  try {
    p.ctx = new (window.AudioContext || window.webkitAudioContext)();
    if (p.ctx.state === "suspended") p.ctx.resume().catch(() => {});
  } catch (e) { p.ctx = null; }
  const md = navigator.mediaDevices;
  if (!p.ctx || !md || typeof md.getUserMedia !== "function"){
    /* nothing here to measure with: not a fault of this device's recognition */
    s.pitch = null;
    sttPitchClose(p);
    return;
  }
  md.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false }
  }).then((ms) => {
    if (s.done || s.pitch !== p || !p.ctx){
      try { ms.getTracks().forEach((t) => t.stop()); } catch (e) {}
      return;
    }
    p.stream = ms;
    try { p.tr = pitchTracker(p.ctx, p.ctx.createMediaStreamSource(ms)); }
    catch (e) { p.tr = null; }
  }).catch(() => {
    p.failed = true;
    pitchDisableHere("마이크를 받아쓰기와 같이 열지 못했습니다");
    sttPitchClose(p);
  });
}
function sttPitchClose(p){
  if (!p) return;
  pitchTrackerStop(p.tr);
  p.tr = null;
  if (p.stream){
    try { p.stream.getTracks().forEach((t) => t.stop()); } catch (e) {}
    p.stream = null;
  }
  const c = p.ctx;
  p.ctx = null;
  if (c && c.state !== "closed"){ try { c.close().catch(() => {}); } catch (e) {} }
}

/* Done listening: the recogniser is asked for its last words, and given a
   moment for them; then it is aborted either way. */
function sttStop(s){
  if (!s || s.stopping || s.done) return;
  s.stopping = true;
  recording = false;
  durationMs = Date.now() - s.startedAt;
  if (hardStop){ clearTimeout(hardStop); hardStop = null; }
  if (s.tick){ clearInterval(s.tick); s.tick = null; }
  if (s.sess.target === "ask" && typeof lessonAskConverting === "function") lessonAskConverting();
  else pairFace("busy");
  setStatus("받아쓰는 중…");
  try { s.rec.stop(); } catch (e) {}
  s.endWait = setTimeout(() => sttFinish(s), STT_END_WAIT_MS);
}

/* Nothing it heard is wanted (the lesson was closed, the page went away). */
function sttAbort(s){
  if (!s || s.done) return;
  s.sess.discarded = true;
  s.stopping = true;
  sttFinish(s);
}

function sttFinish(s){
  if (!s || s.done) return;
  s.done = true;
  if (s.tick){ clearInterval(s.tick); s.tick = null; }
  if (s.endWait){ clearTimeout(s.endWait); s.endWait = null; }
  if (stt === s){
    stt = null;
    recording = false;
    if (hardStop){ clearTimeout(hardStop); hardStop = null; }
    if (!durationMs) durationMs = Date.now() - s.startedAt;
  }
  /* the microphone goes back here, whatever state the recogniser is in */
  const rec = s.rec;
  if (rec){
    rec.onresult = null; rec.onerror = null; rec.onend = null; rec.onstart = null;
    try { rec.abort(); } catch (e) {}
  }
  /* and the pitch measurement's capture with it; what it heard is kept */
  const pm = s.pitch;
  s.pitch = null;
  const pitchFrames = pm && pm.tr ? pm.tr.points.length : 0;
  const pitchHint = pm && pm.tr && !s.sess.discarded ? pitchHintText(pm.tr.points) : "";
  sttPitchClose(pm);
  if (el.sttLive){ el.sttLive.textContent = ""; el.sttLive.hidden = true; }

  const sess = s.sess;
  const release = () => {
    askSessions.delete(sess);
    if (recSession === sess) recSession = null;
  };
  release();
  if (sess.discarded){
    resetMic();
    if (sess.target === "ask"){
      if (typeof lessonAskPreview === "function") lessonAskPreview("");
      /* the bar must be unlocked: a closed lesson's tag is no longer valid and
         this just goes idle; a lesson still open (the page was hidden) says why */
      if (typeof lessonAskFailed === "function")
        lessonAskFailed("화면이 꺼져 받아쓰기를 멈췄습니다 — 다시 말해 주십시오.", sess.tag);
    }
    return;
  }
  const text = sttText(s);
  const ms = Date.now() - s.startedAt;
  if (!text){
    resetMic();
    let why = sttErrorText(s.error);
    /* Nothing written down while the pitch measurement had the microphone too:
       the recogniser lost the microphone, or heard nothing while the measuring
       heard a voice. The measuring is the suspect, so it is switched off on this
       device and recognition is NOT given up on (no switch to Gemini).
       "no-speech" alone is not enough — the person may simply have said nothing;
       it counts only when the measuring heard a voice (the second test). */
    const pitchSuspect = !!pm && !pm.failed &&
      (s.error === "audio-capture" || pitchFrames >= PITCH_MIN_TOTAL);
    if (pitchSuspect){
      pitchDisableHere(s.error ? "받아쓰기 오류 (" + s.error + ")" : "목소리는 들렸는데 받아쓴 글이 없었습니다");
      why = "이 기기에서는 억양 측정이 받아쓰기를 방해하는 것 같아 껐습니다 — 다시 말해 주십시오.";
    } else if (STT_FATAL.test(s.error) && settings.apiKey){
      sttBroken = true;
      refreshMicUi();
      why += " 녹음 방식(Gemini)으로 바꿨습니다 — 다시 눌러 주십시오.";
    }
    if (sess.target === "ask"){
      if (typeof lessonAskFailed === "function") lessonAskFailed(why || "잘 안 들렸습니다 — 다시 말해 주십시오.", sess.tag);
    } else {
      showError(why);
      setStatus(why ? "받아쓰기 실패" : "잘 안 들렸습니다 — 다시 말해 주십시오");
    }
    return;
  }
  if (sess.target === "ask"){
    resetMic();
    if (typeof lessonAskText === "function") lessonAskText(text, sess.tag);
    return;
  }
  runInterpret({ kind: "speech", text: text, lang: s.lang, pitch: pitchHint }, ms);
}

/* the page going to the background must not keep listening */
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && stt) sttAbort(stt);
});
window.addEventListener("pagehide", () => { if (stt) sttAbort(stt); });

/* `lang` ("ko" | "es") is only used on the speech-recognition path, where the
   button said which language is about to be spoken. */
async function startRecording(target, lang){
  if (busy || recording || stt) return;
  /* Claude first and the browser can write speech down: no recording, no
     microphone stream, no AudioContext of ours — see startStt */
  if (useStt()){ startStt(target, target === "ask" ? "ko" : (lang === "es" ? "es" : "ko")); return; }
  if (!settings.apiKey){
    if (settings.claudeKey) showError("이 브라우저는 받아쓰기(음성 인식)를 지원하지 않아 말은 Gemini 키로만 통역됩니다. 글로 쓰시거나 설정에서 Gemini 키를 넣으십시오.");
    else openSettings();
    return;
  }
  showError("");

  /* The session is created and registered BEFORE the microphone is asked for.
     Doing it afterwards meant the first-ever use — where the permission prompt
     can sit on screen for as long as the user takes to read it — bound the
     recording to whatever lesson was open when the stream finally arrived,
     not the one the button was pressed on. A session that does not exist yet
     also cannot be abandoned, so closing the lesson during the prompt did
     nothing at all. */
  const sess = { target: target === "ask" ? "ask" : "interpret", discarded: false, tag: null };
  if (sess.target === "ask"){
    /* stamped with the lesson screen it was asked from, so the answer can only
       ever be delivered back to that same screen */
    if (typeof lessonAskTag === "function") sess.tag = lessonAskTag();
    askSessions.add(sess);
  }
  recSession = sess;
  const drop = () => {
    askSessions.delete(sess);
    if (recSession === sess) recSession = null;
  };

  try {
    /* the meter's AudioContext is made here, inside the tap, before the wait for
       the microphone: it is now closed after every recording, and one made after
       an await may start suspended on a phone and leave the meter at zero */
    try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); } catch (e) {}
    const s = await ensureStream();

    /* the lesson was closed, or another was opened, while the prompt was up */
    if (sess.discarded){
      drop();
      releaseStream();
      resetMic();
      return;
    }

    const mime = pickMime();
    const opts = mime ? { mimeType: mime, audioBitsPerSecond: AUDIO_BPS } : { audioBitsPerSecond: AUDIO_BPS };
    try { recorder = new MediaRecorder(s, opts); }
    catch (e) { recorder = mime ? new MediaRecorder(s, { mimeType: mime }) : new MediaRecorder(s); }

    chunks = [];
    recorder.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    recorder.onstop = onRecordingStopped;
    recorder.start();

    recording = true; sawSpeech = false; silentSince = 0; startedAt = Date.now();
    voicedMs = 0; pauses = 0; lastTick = 0; wasVoiced = false;
    el.mic.classList.add("rec");
    el.mic.textContent = "■";
    setStatus("듣는 중…");
    startLevelMeter(s);
    hardStop = setTimeout(() => { if (recording) stopRecording(); }, MAX_RECORD_MS);
  } catch (e) {
    drop();
    /* the stream may have opened before the recorder failed: give it back */
    releaseStream();
    showError("마이크를 열지 못했습니다.\n" + (e && e.message ? e.message : e) +
      "\n\n주소가 https 로 시작해야 마이크가 열립니다. 브라우저 설정에서 이 사이트의 마이크 권한도 확인하십시오.");
    resetMic();
  }
}

function stopRecording(){
  if (stt){ sttStop(stt); return; }
  if (!recording) return;
  recording = false;
  durationMs = Date.now() - startedAt;
  if (hardStop){ clearTimeout(hardStop); hardStop = null; }
  /* the hint rides on the session, which onRecordingStopped picks up */
  if (recPitch && recSession) recSession.pitch = pitchHintText(recPitch.points);
  stopLevelMeter();
  let stopping = false;
  try {
    if (recorder && recorder.state !== "inactive"){ recorder.stop(); stopping = true; }
  } catch (e) {}
  /* no onstop is coming to hand the microphone back, so hand it back here */
  if (!stopping) releaseStream();
}

async function onRecordingStopped(){
  const mime = baseMime(recorder && recorder.mimeType);
  const blob = new Blob(chunks, { type: mime });
  chunks = [];
  /* the recording is complete in `blob`: the microphone goes back right away,
     before anything slow — see ensureStream. Not if a new recording already
     took the same stream in the moment before this event arrived. */
  if (!recording) releaseStream();

  /* A recording with no session predates this code path or arrived after a
     failed open; treating it as a translation is the old, safe default. */
  const sess = recSession || { target: "interpret", discarded: false, tag: null };
  /* released only once this recording is completely done with — the session has
     to stay reachable across the await below so the lesson can still abandon it */
  const release = () => {
    askSessions.delete(sess);
    if (recSession === sess) recSession = null;
  };

  if (sess.discarded){ release(); resetMic(); return; }

  /* The recording has ended; what follows is asynchronous. Telling the question
     bar now is what stops it looking like it is still recording — that appearance
     is how a tap meant as "stop" used to start a second question instead. */
  if (sess.target === "ask" && typeof lessonAskConverting === "function") lessonAskConverting();

  if (durationMs < MIN_SPEECH_MS || blob.size < 1000){
    release();
    setStatus("너무 짧습니다 — 다시 말해 주십시오");
    resetMic();
    /* the lesson screen covers the page, so setStatus above is invisible there
       and the question bar has to be told to unlock itself */
    if (sess.target === "ask" && typeof lessonAskTooShort === "function") lessonAskTooShort(sess.tag);
    return;
  }

  let b64 = "";
  try {
    b64 = await blobToBase64(blob);
  } catch (e) {
    /* this used to reject out of an onstop handler, leaving the microphone stuck
       mid-state and the question bar locked with nothing said */
    release();
    resetMic();
    const why = (e && e.message) ? String(e.message) : "녹음을 읽지 못했습니다.";
    if (sess.target === "ask" && typeof lessonAskFailed === "function") lessonAskFailed(why, sess.tag);
    else { showError(why); setStatus("녹음을 읽지 못했습니다"); }
    return;
  }

  /* Asked again on the far side of the conversion: the lesson may have been
     closed while it ran, and the user who closed it does not want the question
     sent. This is the window that used to strand a stale destination. */
  if (sess.discarded){ release(); resetMic(); return; }
  release();

  if (sess.target === "ask" && typeof lessonAskAudio === "function"){
    resetMic();
    /* the tag goes with it: the question bar checks that the screen it was asked
       from is still the screen in front of the user before spending anything */
    await lessonAskAudio(b64, mime, durationMs, sess.tag);
    return;
  }
  await runInterpret({ kind: "audio", data: b64, mime: mime, pitch: sess.pitch || "" }, durationMs);
}

/* Shared path for both spoken and typed input. */
async function runInterpret(src, audioMs){
  busy = true;
  showError("");
  el.mic.classList.remove("rec");
  el.mic.classList.add("busy");
  el.mic.textContent = "…";
  el.mic.disabled = true;
  pairFace("busy");
  el.textSend.disabled = true;
  setStatus("번역 중…");

  const t0 = Date.now();
  let firstTextAt = 0;

  try {
    const out = await interpret(src, (acc) => {
      if (!firstTextAt) firstTextAt = Date.now();
      const p = partialParse(acc);
      if (p.dst) renderLive(p);
    });

    const p = partialParse(out.text);
    if (!p.dst) throw new Error("형식을 알 수 없는 응답입니다.\n" + out.text.slice(0, 300));

    const elapsed = Date.now() - t0;
    /* only real audio is billed as audio; a transcript is text */
    const audTok = audioMs && src.kind === "audio" ? Math.round((audioMs / 1000) * AUDIO_TOKENS_PER_SEC) : 0;
    const inTok = (out.usage && out.usage.inTok) || (audTok + 320);
    const outTok = (out.usage && out.usage.outTok) || Math.round((p.dst.length + p.src.length) / 2.5);
    const cost = computeCost(out.model, inTok, outTok, audTok);
    /* Claude's tokens were already counted where they were billed */
    if (!out.billed) addUsage(inTok, outTok, audTok, cost);
    refreshMeter();

    if (/^UNCLEAR$/i.test(p.dst)){
      setStatus(src.kind === "text" ? "번역할 내용을 알아보지 못했습니다" : "잘 안 들렸습니다 — 다시 말해 주십시오");
      el.result.innerHTML = "";
      renderHistoryOnly();
    } else {
      const lang = p.lang || guessLang(p.src);
      const entry = {
        at: new Date().toISOString(),
        via: src.kind,
        from: lang,
        to: lang === "ko" ? "es" : "ko",
        src: p.src,
        dst: p.dst,
        tip: p.tip,
        study: p.study,
        model: out.model,
        /* what the browser's speech recognition wrote down, before the AI tidied it */
        heard: src.kind === "speech" ? String(src.text || "") : undefined,
        ms: elapsed,
        audioMs: audioMs || 0,
        inTok: inTok, outTok: outTok, cost: cost
      };
      appendLog(entry);
      render(entry);
      if (settings.autoSpeak) speak(entry.dst, entry.to);
      const shown = firstTextAt ? ((firstTextAt - t0) / 1000).toFixed(1) + "초 만에 시작 · " : "";
      setStatus(shown + (elapsed / 1000).toFixed(1) + "초 · " + out.model);
    }
  } catch (e) {
    showError((e && e.message) ? e.message : String(e));
    setStatus("실패했습니다");
  } finally {
    busy = false;
    resetMic();
    el.textSend.disabled = false;
    if (reloadPending) setTimeout(flushPendingReload, 1500);
  }
}

async function translateTyped(){
  if (busy || recording || stt) return;
  if (!hasAnyKey()){ openSettings(); return; }
  const text = el.textIn.value.trim();
  if (!text) return;
  if (text.length > 6000){ showError("글이 너무 깁니다. 6000자 이내로 나눠서 넣어주십시오."); return; }
  el.textIn.blur();
  await runInterpret({ kind: "text", text: text }, 0);
  el.textIn.value = "";
  autoGrow();
}

function guessLang(text){ return /[가-힣]/.test(text) ? "ko" : "es"; }

function resetMic(){
  el.mic.classList.remove("rec","busy");
  el.mic.textContent = "🎙";
  el.mic.disabled = false;
  pairFace("idle");
}

/* ---------------- rendering ---------------- */

function esc(s){
  return String(s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
}
function dirLabel(from, to){
  const n = { ko:"한국어", es:"스페인어", other:"외국어" };
  return (n[from] || from) + " <b>&rarr;</b> " + (n[to] || to);
}

/* live streaming view: translation appears while it is still being written */
function renderLive(p){
  const lang = p.lang || "es";
  const to = lang === "ko" ? "es" : "ko";
  el.result.innerHTML =
    '<div class="card live">' +
      '<div class="dir">' + dirLabel(lang, to) + '</div>' +
      '<p class="dst ' + to + '">' + esc(p.dst) +
        (p.dstDone ? "" : '<span class="caret"></span>') + '</p>' +
      '<p class="src">' + esc(p.src) + '</p>' +
      tipHtml(p.tip) +
    '</div>';
}

function tipHtml(tip){
  return tip ? '<div class="tip"><span>💡</span><p>' + esc(tip) + '</p></div>' : "";
}

function render(entry){
  el.result.innerHTML =
    '<div class="card live">' +
      '<div class="dir">' + dirLabel(entry.from, entry.to) + '</div>' +
      '<p class="dst ' + entry.to + '">' + esc(entry.dst) + '</p>' +
      '<p class="src">' + esc(entry.src) + '</p>' +
      (entry.heard ? '<p class="heard">🎤 받아쓰기: ' + esc(entry.heard) + '</p>' : "") +
      tipHtml(entry.tip) +
      '<div class="row">' +
        '<button class="mini" data-act="speak">🔊 읽어주기</button>' +
        '<button class="mini" data-act="copy">복사</button>' +
      '</div>' +
    '</div>';
  el.result.querySelector('[data-act="speak"]').onclick = () => speak(entry.dst, entry.to);
  el.result.querySelector('[data-act="copy"]').onclick = async (ev) => {
    try {
      await navigator.clipboard.writeText(entry.dst);
      ev.target.textContent = "복사됨";
      setTimeout(() => { ev.target.textContent = "복사"; }, 1200);
    } catch (e) {}
  };
  renderHistoryOnly();
  el.main.scrollTop = 0;
}

/* Whichever way the exchange went, the Spanish side is what gets studied. */
function spanishOf(e){ return e.to === "es" ? e.dst : e.src; }
function koreanOf(e){ return e.to === "es" ? e.src : e.dst; }

let hideMeaning = jget("interp.hideMeaning", false);

function renderHistoryOnly(){
  const log = loadLog().slice(0, -1).slice(-40).reverse();
  if (!log.length){ el.histWrap.innerHTML = ""; return; }

  let html =
    '<div class="study-head">' +
      '<span class="hist-title">공부할 표현</span>' +
      '<button class="mini" id="toggleMeaning">' + (hideMeaning ? "뜻 보이기" : "뜻 가리기") + '</button>' +
    '</div>';

  for (let i = 0; i < log.length; i++){
    const e = log[i];
    const items = Array.isArray(e.study) ? e.study : [];
    html += '<div class="scard">' +
      '<div class="s-es">' + esc(spanishOf(e)) + '</div>' +
      '<div class="s-ko' + (hideMeaning ? " masked" : "") + '">' + esc(koreanOf(e)) + '</div>';
    if (items.length){
      html += '<div class="chips">';
      for (let j = 0; j < items.length; j++){
        html += '<button class="chip-item" data-say="' + esc(items[j].es) + '">' +
            '<span class="c-es">' + esc(items[j].es) + '</span>' +
            '<span class="c-ko' + (hideMeaning ? " masked" : "") + '">' + esc(items[j].ko) + '</span>' +
          '</button>';
      }
      html += '</div>';
    }
    html += tipHtml(e.tip);
    html += '</div>';
  }
  el.histWrap.innerHTML = html;

  const tog = $("toggleMeaning");
  if (tog) tog.onclick = () => {
    hideMeaning = !hideMeaning;
    jset("interp.hideMeaning", hideMeaning);
    renderHistoryOnly();
  };
  el.histWrap.querySelectorAll(".chip-item").forEach((b) => {
    b.onclick = () => {
      const ko = b.querySelector(".c-ko");
      if (ko && ko.classList.contains("masked")) { ko.classList.remove("masked"); return; }
      speak(b.getAttribute("data-say"), "es");
    };
  });
  el.histWrap.querySelectorAll(".s-ko.masked").forEach((n) => {
    n.onclick = () => n.classList.remove("masked");
  });
}

function speak(text, lang){
  try {
    if (!window.speechSynthesis) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang === "es" ? "es-MX" : "ko-KR";
    u.rate = 0.98;
    window.speechSynthesis.speak(u);
  } catch (e) {}
}

function showError(msg){ el.errBox.innerHTML = msg ? '<div class="err">' + esc(msg) + '</div>' : ""; }
function setStatus(s){ el.status.textContent = s; }

function showWelcome(){
  const log = loadLog();
  if (log.length){ render(log[log.length - 1]); return; }
  el.result.innerHTML =
    '<div class="hint">' +
      '버튼을 누르고 <b>한국어</b>로 말하면 스페인어가,<br>' +
      '<b>스페인어</b>로 말하면 한국어가 나옵니다.<br><br>' +
      '방향은 자동으로 정해집니다.<br>' +
      '더듬거나 반복해도 알아서 정리해 줍니다.<br>' +
      '문장마다 따로 처리하므로 오래 써도 딴소리하지 않습니다.' +
    '</div>';
}

/* ---------------- daily study note ---------------- */

const SUMMARY_PROMPT = [
  "You are making a study note for a Korean speaker living in Mexico who is learning Spanish.",
  "Below is everything they interpreted today, as JSON. Each row has the Spanish (es),",
  "the Korean (ko), an optional tip, and the study chunks they already saw.",
  "",
  "Write ONE plain-text note in Korean they can read on their phone. Rules:",
  "- Plain text only. No markdown, no #, no *, no tables. KakaoTalk cannot render them.",
  "- Merge duplicates and near-duplicates. If they hit the same phrase five times, list it once.",
  "- Put the highest-value items first. Value = they will need it again soon.",
  "- Drop anything trivial, one-off, or that carries no learning (greetings, yes/no, bare numbers).",
  "- Never invent a word or sentence that is not in the data.",
  "",
  "Use exactly this shape, and omit any section that would be empty:",
  "",
  "[MONTH]월 [DAY]일 스페인어",
  "대화 [N]회",
  "",
  "[ 오늘의 단어 ]",
  "- spanish : 한국어 뜻",
  "(up to 12, most useful first)",
  "",
  "[ 꼭 외울 문장 ]",
  "1. spanish",
  "   한국어",
  "(up to 6, the ones actually worth memorising)",
  "",
  "[ 알아둘 것 ]",
  "- one short Korean line",
  "(up to 4, merge overlapping tips, skip the section if there are none)",
  "",
  "Output the note only. No preamble, no closing remark."
].join("\n");

/* genConfig is optional: the daily note keeps the cheap default, the audio
   lesson asks for more reasoning because it writes grammar notes.

   `input` is normally a string. The lesson's question bar passes the part array
   the API also accepts, so a spoken question can be sent as audio without a
   second copy of this function; `audioMs` then lets the audio tokens be
   estimated the same way the interpreter estimates them. Existing callers pass
   neither and behave exactly as before. */
async function callPlain(systemInstr, input, genConfig, audioMs, net){
  net = net || {};
  const res = await fetchRetry(API_URL, {
    method: "POST",
    signal: net.signal,
    headers: { "x-goog-api-key": settings.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: settings.model,
      system_instruction: systemInstr,
      input: input,
      generation_config: genConfig || { temperature: 0.3, thinking_level: "low" }
    })
  }, net.onRetry);
  const raw = await res.text();
  let json = null; try { json = JSON.parse(raw); } catch (e) {}
  if (!res.ok){
    throw apiError(res.status, (json && json.error && json.error.message) || raw.slice(0, 400), settings.model);
  }
  const text = extractText(json);
  if (!text) throw new Error("정리 결과를 받지 못했습니다.\n" + raw.slice(0, 300));
  noteAi("gemini", settings.model);
  const u = readUsage(json);
  if (u){
    /* the reply's own token count already covers the audio, so audTok is only
       carved out of it for the meter's "음성" line — never added on top */
    const audTok = audioMs ? Math.min(u.inTok, Math.round((audioMs / 1000) * AUDIO_TOKENS_PER_SEC)) : 0;
    addUsage(u.inTok - audTok, u.outTok, audTok,
             computeCost(settings.model, u.inTok - audTok, u.outTok, audTok));
    refreshMeter();
  }
  return text.trim();
}

/* ---------------- Claude (optional) ----------------

   Only text goes here: the lesson script and typed lesson questions. The key
   travels in the x-api-key header, never in a URL. Anthropic answers a browser
   only when the request carries anthropic-dangerous-direct-browser-access
   (measured 2026-10-25: without it the reply has no Access-Control-Allow-Origin
   and the browser drops it). */
const CLAUDE_URL = "https://api.anthropic.com/v1/messages";
const CLAUDE_API_VERSION = "2026-10-21";

/* the shape of an Anthropic API key, checked without calling anything */
function claudeKeyShape(k){
  return /^sk-ant-[A-Za-z0-9_-]{20,300}$/.test(String(k || ""));
}

/* An error that is worth handing to Gemini rather than showing. `partial` is
   whatever text had arrived, so a caller with no Gemini key can still try to
   salvage it. */
function claudeError(msg, status, partial){
  const e = new Error(msg);
  e.claude = true;
  e.status = status || 0;
  e.partial = partial || "";
  return e;
}

/* Which key, why, what to do — the Claude side of geminiWhy. Error types are
   Anthropic's (402 billing_error, 429 rate_limit_error, 529 overloaded_error);
   a low credit balance has also been reported as a 400 that says so. */
function claudeWhy(status, type, msg){
  const m = String(msg || "");
  if (status === 401 || type === "authentication_error")
    return "Claude 키가 맞지 않습니다. 설정에서 키를 다시 넣으십시오 (발급: platform.claude.com → API Keys).";
  if (status === 402 || type === "billing_error" || /credit balance|billing/i.test(m))
    return "Claude 키가 막혔습니다 — 크레딧(잔액)이 없습니다. platform.claude.com → Billing 에서 충전하십시오.";
  if (status === 403 || type === "permission_error")
    return "Claude 키에 이 요청 권한이 없습니다. platform.claude.com 에서 키와 워크스페이스 설정을 확인하십시오.";
  if (status === 429 || type === "rate_limit_error")
    return "Claude 요청 한도에 걸렸습니다. 잠시 뒤 다시 하십시오 (한도: platform.claude.com → Limits).";
  if (status === 529 || type === "overloaded_error")
    return "Claude 서버가 붐빕니다. 잠시 뒤 다시 하십시오.";
  if (status >= 500) return "Claude 서버가 잠시 응답하지 않습니다. 잠시 뒤 다시 하십시오.";
  return "";
}

/* One streamed Messages call. Streaming keeps a long script from sitting on
   an idle connection that a mobile network may drop. Resolves with the text;
   a cut-off reply, a refusal or an empty one rejects. */
async function callClaude(system, text, opts){
  opts = opts || {};
  const want = opts.model || settings.claudeModel;
  const model = CLAUDE_MODELS[want] ? want : DEFAULTS.claudeModel;
  const key = opts.key || settings.claudeKey;
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctl && opts.timeoutMs ? setTimeout(() => ctl.abort(), opts.timeoutMs) : null;
  let acc = "", inTok = 0, outTok = 0, stop = "", failMsg = "";
  try {
    let res;
    try {
      res = await fetchRetry(CLAUDE_URL, {
        method: "POST",
        signal: ctl ? ctl.signal : undefined,
        headers: {
          "x-api-key": key,
          "anthropic-version": CLAUDE_API_VERSION,
          "anthropic-dangerous-direct-browser-access": "true",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: model,
          max_tokens: opts.maxTokens || 8000,
          stream: true,
          system: system,
          output_config: { effort: opts.effort || "medium" },
          messages: [{ role: "user", content: String(text) }]
        })
      }, opts.onRetry);
    } catch (e) {
      const timedOut = !!(ctl && ctl.signal.aborted);
      const ce = claudeError(timedOut ? "Claude 응답 시간 초과" : "Claude 연결 실패", 0);
      if (!timedOut && e && e.network) ce.network = true;
      throw ce;
    }
    if (!res.ok){
      const raw = await res.text().catch(() => "");
      let j = null; try { j = JSON.parse(raw); } catch (e) {}
      const m = (j && j.error && j.error.message) || raw.slice(0, 200);
      const why = claudeWhy(res.status, (j && j.error && j.error.type) || "", m);
      throw claudeError((why ? why + "\n" : "") + "Claude API " + res.status + " (" + model + ") " + m, res.status);
    }
    const onEv = (ev) => {
      if (!ev || typeof ev !== "object") return;
      if (ev.type === "message_start" && ev.message && ev.message.usage){
        const u = ev.message.usage;
        inTok = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        outTok = u.output_tokens || outTok;
      } else if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta"){
        acc += ev.delta.text || "";
        if (opts.onDelta && ev.delta.text){ try { opts.onDelta(acc); } catch (e) {} }
      } else if (ev.type === "message_delta"){
        if (ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
        if (ev.usage && typeof ev.usage.output_tokens === "number") outTok = ev.usage.output_tokens;
      } else if (ev.type === "error"){
        failMsg = (ev.error && ev.error.message) || "stream error";
      }
    };
    try {
      if (res.body && res.body.getReader){
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;){
          const r = await reader.read();
          if (r.done) break;
          buf = feedSse(buf + dec.decode(r.value, { stream: true }), onEv);
        }
        feedSse(buf + "\n", onEv);
      } else {
        feedSse((await res.text()) + "\n", onEv);
      }
    } catch (e) {
      throw claudeError(ctl && ctl.signal.aborted ? "Claude 응답 시간 초과" : "Claude 응답이 끊겼습니다", 0, acc);
    }
    /* billed whether or not the text turns out usable */
    if (inTok || outTok){
      addUsage(inTok, outTok, 0, computeCost(model, inTok, outTok, 0), "claude");
      refreshMeter();
    }
    if (opts.meta){ opts.meta.inTok = inTok; opts.meta.outTok = outTok; opts.meta.model = model; }
    if (failMsg){
      const busyNow = /overload/i.test(failMsg) ? "Claude 서버가 붐빕니다. 잠시 뒤 다시 하십시오.\n" : "";
      throw claudeError(busyNow + "Claude 오류: " + failMsg, 0, acc);
    }
    if (stop === "max_tokens") throw claudeError("Claude 답이 길이 한도에서 잘렸습니다", 0, acc);
    if (stop === "refusal") throw claudeError("Claude 가 답을 거절했습니다", 0, acc);
    if (!acc.trim()) throw claudeError("Claude 답이 비어 있습니다", 0, acc);
    noteAi("claude", model);
    return acc.trim();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* Text routing. With a Claude key the request goes to Claude first; any
   failure (network, 4xx/5xx, cut off, refused, or `validate` throwing on the
   text) hands the same request to Gemini through `geminiCall`, provided there
   is a Gemini key. Without a Claude key it is exactly `geminiCall()`.

   `route` is shared by retries of one job: once Claude has failed and Gemini
   is there, the retry goes straight to Gemini instead of paying Claude again.
   With no Gemini key a soft failure (cut off, unparseable) returns Claude's
   text so the caller's own salvage can still use it. */
async function viaClaude(system, text, geminiCall, opts){
  opts = opts || {};
  const route = opts.route || {};
  if (!settings.claudeKey || (route.claudeFailed && settings.apiKey)) return geminiCall();
  /* «Gemini 먼저»: the same two, the other way round */
  let gErr = null;
  if (!claudeFirst() && !route.geminiFailed){
    try { const r = await geminiCall(); route.by = "gemini"; return r; }
    catch (e) { gErr = e; route.geminiFailed = true; }
    const note = "Gemini 실패 → Claude 로 대신";
    try { if (opts.onFallback) opts.onFallback(note, gErr); else setStatus(note); } catch (e) {}
  }
  let err = null, got = "";
  try {
    got = await callClaude(system, text, opts);
    if (opts.validate) opts.validate(got);
    route.by = "claude";
    return got;
  } catch (e) {
    err = e;
  }
  route.claudeFailed = true;
  if (!settings.apiKey || gErr || route.geminiFailed){
    route.by = "claude";
    /* nothing (left) to fall back to: the text Claude did send (a complete
       reply that failed `validate`, or a cut-off one) goes to the caller's own
       salvage */
    const text2 = got || (err && err.partial) || "";
    if (text2) return text2;
    if (gErr) throw bothFailed([gErr, err], ["gemini", "claude"]);
    throw err;
  }
  route.by = "gemini";
  const note = "Claude 실패 → Gemini 로 대신";
  try { if (opts.onFallback) opts.onFallback(note, err); else setStatus(note); } catch (e) {}
  try { return await geminiCall(); }
  catch (e2) { throw bothFailed([err, e2], ["claude", "gemini"]); }
}

function todaysEntries(){
  const d = todayKey();
  /* each entry's own timestamp goes through the same 03:00 rule — comparing it
     to the raw UTC slice of `at` would put the two on different calendars */
  return loadLog().filter((e) => e && e.at && studyDate(e.at) === d);
}

async function buildDailyNote(rows){
  const payload = rows.map((e) => ({
    es: spanishOf(e),
    ko: koreanOf(e),
    tip: e.tip || undefined,
    chunks: (e.study || []).map((s) => s.es + " = " + s.ko)
  }));
  /* the same study day the rows were filtered by, so a note written at 1 a.m.
     is not headed with tomorrow's date */
  const iso = todayKey();
  const header = "오늘은 " + Number(iso.slice(5, 7)) + "월 " + Number(iso.slice(8, 10)) +
                 "일이고, 대화는 " + rows.length + "회입니다.\n\n";
  const body = header + JSON.stringify(payload);
  /* Claude first when there is a Claude key (low effort: it is a summary) */
  return await viaClaude(SUMMARY_PROMPT, body, () => callPlain(SUMMARY_PROMPT, body), {
    maxTokens: SUMMARY_CLAUDE_MAX_TOKENS, effort: "low", timeoutMs: SUMMARY_CLAUDE_TIMEOUT_MS
  });
}
const SUMMARY_CLAUDE_MAX_TOKENS = 8000;
const SUMMARY_CLAUDE_TIMEOUT_MS = 90000;

async function sendDailyNote(){
  if (busy || recording || stt) return;
  if (!hasAnyKey()){ openSettings(); return; }

  const rows = todaysEntries();
  if (!rows.length){ alert("오늘 나눈 대화가 없습니다."); return; }

  const btn = el.sendKakao;
  busy = true;
  if (btn) btn.disabled = true;
  showError("");
  setStatus("오늘 대화를 정리하는 중…");

  try {
    const note = await buildDailyNote(rows);
    setStatus("보내는 중…");

    let handled = false;
    if (navigator.share){
      try { await navigator.share({ text: note }); handled = true; }
      catch (e) { if (e && e.name === "AbortError") handled = true; } // user closed the sheet
    }
    if (!handled){
      try {
        await navigator.clipboard.writeText(note);
        alert("복사했습니다.\n카카오톡 → 나와의 채팅 에 붙여넣으십시오.");
      } catch (e) {
        showError("보내기와 복사가 모두 막혔습니다. 아래 내용을 직접 복사하십시오.\n\n" + note);
      }
    }
    setStatus("정리 " + rows.length + "건 보냄");
  } catch (e) {
    showError((e && e.message) ? e.message : String(e));
    setStatus("정리에 실패했습니다");
  } finally {
    busy = false;
    if (btn) btn.disabled = false;
  }
}

/* ---------------- export / share ---------------- */

function exportLog(){
  const log = loadLog();
  if (!log.length){ alert("내보낼 기록이 없습니다."); return; }
  const blob = new Blob([JSON.stringify(log, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "interprete_" + todayKey() + ".json";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function shareApp(){
  const url = location.href.split("#")[0];
  const data = {
    title: "통역기",
    text: "한국어-스페인어 실시간 통역기입니다. 열어서 본인 Gemini API 키만 넣으면 바로 쓸 수 있습니다.",
    url: url
  };
  try {
    if (navigator.share){ await navigator.share(data); return; }
    await navigator.clipboard.writeText(url);
    alert("주소를 복사했습니다. 동료에게 보내주십시오.\n\n" + url);
  } catch (e) {}
}

/* ---------------- dialogs ---------------- */

function openDlg(d){
  if (typeof d.showModal === "function"){ try { d.showModal(); return; } catch (e) {} }
  d.setAttribute("open", "");
}
function closeDlg(d){
  if (typeof d.close === "function"){ try { d.close(); return; } catch (e) {} }
  d.removeAttribute("open");
}

function openSettings(){
  el.verNow.textContent = APP_VERSION;
  el.verMsg.textContent = "";
  el.apiKey.value = settings.apiKey;
  el.model.value = settings.model;
  el.dialect.value = settings.dialect;
  el.autoSpeak.checked = !!settings.autoSpeak;
  el.autoStop.checked = !!settings.autoStop;
  el.silence.value = settings.silenceMs;
  el.stream.checked = !!settings.stream;
  if (el.pitchHint){
    const off = pitchAutoOff();
    el.pitchHint.checked = settings.pitchHint !== false && !off;
    if (el.pitchNote){
      el.pitchNote.hidden = !(off && settings.pitchHint !== false);
      el.pitchNote.textContent = off
        ? "이 기기에서 억양 측정이 받아쓰기를 방해하는 것 같아 자동으로 껐습니다 (" + (off.why || "") +
          "). 다시 켜려면 체크하고 저장하십시오."
        : "";
    }
  }
  el.freeLimit.value = settings.freeLimit;
  el.fx.value = settings.fx;
  el.claudeKey.value = settings.claudeKey;
  el.claudeModel.value = CLAUDE_MODELS[settings.claudeModel] ? settings.claudeModel : DEFAULTS.claudeModel;
  if (el.aiOrder) el.aiOrder.value = settings.aiOrder === "gemini" ? "gemini" : "claude";
  el.claudeMsg.textContent = "";
  el.keyMsg.textContent = "";
  el.keyRecvIn.value = "";
  if (typeof lessonFillSettings === "function") lessonFillSettings();
  openDlg(el.settings);
}

el.openSettings.onclick = openSettings;
el.saveSettings.onclick = () => {
  settings.apiKey = el.apiKey.value.trim();
  settings.model = el.model.value.trim() || DEFAULTS.model;
  settings.dialect = el.dialect.value;
  settings.autoSpeak = el.autoSpeak.checked;
  settings.autoStop = el.autoStop.checked;
  settings.silenceMs = Math.min(MAX_PAUSE_MS, Math.max(800, Number(el.silence.value) || DEFAULTS.silenceMs));
  settings.stream = el.stream.checked;
  if (el.pitchHint){
    /* checked: on, and a switch-off made by this device is forgotten.
       Unchecked while it was switched off automatically: left as it is, so
       saving some other setting does not turn that into the user's choice. */
    if (el.pitchHint.checked){
      settings.pitchHint = true;
      try { localStorage.removeItem(PITCH_OFF_KEY); } catch (e) {}
    } else if (!pitchAutoOff()) settings.pitchHint = false;
  }
  settings.freeLimit = Math.max(0, Number(el.freeLimit.value) || 0);
  settings.fx = Math.max(0, Number(el.fx.value) || 0);
  settings.claudeKey = el.claudeKey.value.trim();
  settings.claudeModel = CLAUDE_MODELS[el.claudeModel.value] ? el.claudeModel.value : DEFAULTS.claudeModel;
  if (el.aiOrder) settings.aiOrder = el.aiOrder.value === "gemini" ? "gemini" : "claude";
  persist();
  if (typeof lessonSaveSettings === "function") lessonSaveSettings();
  closeDlg(el.settings);
  showError("");
  refreshMeter();
  refreshMicUi();
  setStatus(hasAnyKey() ? "준비됨 — 버튼을 누르고 말하십시오" : "API 키를 먼저 넣어주십시오");
};
el.shareBtn.onclick = shareApp;

/* 확인: the key's shape only — no request, nothing billed */
el.claudeCheck.onclick = () => {
  const k = el.claudeKey.value.trim();
  el.claudeMsg.textContent = !k ? "Claude 키가 비어 있습니다 (없어도 됩니다 — 그러면 전부 Gemini 로 합니다)."
    : claudeKeyShape(k) ? "형식은 맞습니다 (sk-ant-…). 실제로 되는지는 «실제 호출 시험» 으로 확인하십시오."
    : "형식이 맞지 않습니다. sk-ant- 로 시작하는 키를 그대로 붙여넣으십시오.";
};
/* one real, tiny call — only when this button is pressed */
el.claudeTest.onclick = async () => {
  const k = el.claudeKey.value.trim();
  if (!claudeKeyShape(k)){ el.claudeCheck.onclick(); return; }
  el.claudeTest.disabled = true;
  el.claudeMsg.textContent = "Claude 에 한 번 물어보는 중…";
  try {
    await callClaude("Reply with the single word: ok", "ping",
                     { key: k, model: el.claudeModel.value, maxTokens: 512, effort: "low", timeoutMs: 30000 });
    el.claudeMsg.textContent = "연결 성공 — " + el.claudeModel.value + " 가 답했습니다. 저장을 눌러야 적용됩니다.";
  } catch (e) {
    /* a reply that came back but was cut or empty still proves the key works */
    el.claudeMsg.textContent = e && e.claude && !e.status && /잘렸|비어/.test(e.message)
      ? "연결 성공 (짧은 시험 답). 저장을 눌러야 적용됩니다."
      : "실패: " + ((e && e.message) || String(e));
  } finally {
    el.claudeTest.disabled = false;
  }
};

/* ---------------- moving keys to another device ----------------

   The keys ride in the URL FRAGMENT (#import=…). A fragment is never sent in
   an HTTP request, so neither GitHub Pages nor a link-preview fetcher sees
   it, and it is not part of a Referer. The receiving page reads it, removes
   it from the address bar with history.replaceState, and only then asks. */
const KEY_LINK_BASE = "https://pjk641752.github.io/interprete/";
const GOOGLE_KEY_RE = /^[A-Za-z0-9_-]{20,200}$/;

function b64urlEncode(str){
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(s){
  let t = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (t.length % 4) t += "=";
  const bin = atob(t);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/* what the dialog shows right now, falling back to what is saved */
function keysToSend(){
  const ttsBox = document.getElementById("lTtsKey");
  const g = (el.apiKey.value || settings.apiKey || "").trim();
  const c = (el.claudeKey.value || settings.claudeKey || "").trim();
  const t = ((ttsBox && ttsBox.value) || (typeof lset !== "undefined" && lset.ttsKey) || "").trim();
  const out = {};
  if (GOOGLE_KEY_RE.test(g)) out.g = g;
  if (GOOGLE_KEY_RE.test(t)) out.t = t;
  if (claudeKeyShape(c)) out.c = c;
  return out;
}

function makeKeyLink(keys){
  return KEY_LINK_BASE + "#import=" + b64urlEncode(JSON.stringify(Object.assign({ v: 1 }, keys)));
}

/* Accepts the whole link, or just the part after #import=. Returns only keys
   of the right shape; anything else in the payload is ignored. */
function parseKeyLink(s){
  const m = /import=([A-Za-z0-9_-]+)/.exec(String(s || ""));
  if (!m) throw new Error("키 링크가 아닙니다.");
  let obj = null;
  try { obj = JSON.parse(b64urlDecode(m[1])); } catch (e) { throw new Error("키 링크가 깨져 있습니다. 링크 전체를 다시 복사하십시오."); }
  if (!obj || typeof obj !== "object") throw new Error("키 링크가 깨져 있습니다.");
  const out = {};
  if (typeof obj.g === "string" && GOOGLE_KEY_RE.test(obj.g)) out.g = obj.g;
  if (typeof obj.t === "string" && GOOGLE_KEY_RE.test(obj.t)) out.t = obj.t;
  if (typeof obj.c === "string" && claudeKeyShape(obj.c)) out.c = obj.c;
  if (!Object.keys(out).length) throw new Error("링크 안에 쓸 수 있는 키가 없습니다.");
  return out;
}

const KEY_NAMES = { g: "Gemini 키", t: "Cloud TTS 키", c: "Claude 키" };

function storedKey(k){
  if (k === "g") return settings.apiKey || "";
  if (k === "c") return settings.claudeKey || "";
  if (typeof lset !== "undefined") return lset.ttsKey || "";
  const ls = jget("interp.lesson", {});
  return (ls && ls.ttsKey) || "";
}

/* one line per key: new, replaces a different key, or already the same */
function keyImportPlan(keys){
  return Object.keys(keys).map((k) => {
    const had = storedKey(k);
    const state = !had ? "새로 넣음" : had === keys[k] ? "이미 같음" : "기존 키를 덮어씀";
    return "· " + KEY_NAMES[k] + " (…" + keys[k].slice(-4) + ") — " + state;
  });
}

function applyKeys(keys){
  if (keys.g) settings.apiKey = keys.g;
  if (keys.c) settings.claudeKey = keys.c;
  persist();
  if (keys.t){
    if (typeof lset !== "undefined"){
      if (lset.ttsKey !== keys.t){
        /* a new key is a new project: the remembered voice pick is redone,
           exactly as saving a new key in the dialog does */
        lset.voiceEs = ""; lset.voiceEsCode = ""; lset.voiceKo = ""; lset.voiceKoCode = "";
      }
      lset.ttsKey = keys.t;
      lset.engine = "cloud";
      lpersist();
    } else {
      const ls = jget("interp.lesson", {}) || {};
      if (ls.ttsKey !== keys.t){ ls.voiceEs = ""; ls.voiceEsCode = ""; ls.voiceKo = ""; ls.voiceKoCode = ""; }
      ls.ttsKey = keys.t;
      ls.engine = "cloud";
      jset("interp.lesson", ls);
    }
  }
}

/* asks, then stores; returns true when keys were stored */
function importKeys(keys){
  const plan = keyImportPlan(keys);
  const ok = confirm("이 링크의 키 " + plan.length + "개를 이 기기에 넣을까요?\n\n" + plan.join("\n") +
                     "\n\n넣은 뒤 링크를 보낸 메시지는 지우십시오. 링크를 눌러 여셨다면 브라우저 방문 기록에서도 지우십시오" +
                     " (설정 → 키 받기 칸에 붙여넣으면 기록이 남지 않습니다).");
  if (!ok) return false;
  applyKeys(keys);
  refreshMeter();
  refreshMicUi();
  if (el.settings.open) openSettings();          // the dialog shows the new values
  setStatus(settings.apiKey ? "키를 넣었습니다 — 준비됨" : "키를 넣었습니다");
  return true;
}

/* the link was opened: take the keys out of the address bar FIRST, whatever
   the answer to the question turns out to be */
function importFromHash(){
  const h = location.hash || "";
  if (!/^#import=/.test(h)) return;
  try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
  let keys = null;
  try { keys = parseKeyLink(h); }
  catch (e) { alert((e && e.message) || "키 링크를 읽지 못했습니다."); return; }
  importKeys(keys);
}

el.keySend.onclick = async () => {
  const keys = keysToSend();
  const n = Object.keys(keys).length;
  if (!n){ el.keyMsg.textContent = "보낼 키가 없습니다. 먼저 키를 넣으십시오."; return; }
  const link = makeKeyLink(keys);
  const text = "통역기 키 " + n + "개 (" + Object.keys(keys).map((k) => KEY_NAMES[k]).join(", ") + ")\n" +
               "받을 기기에서 이 링크를 여십시오. 넣은 뒤 이 메시지는 지우십시오.\n" + link;
  let done = false;
  if (navigator.share){
    try { await navigator.share({ text: text }); done = true; }
    catch (e) { if (e && e.name === "AbortError") { el.keyMsg.textContent = "보내기를 취소했습니다."; return; } }
  }
  if (!done){
    try { await navigator.clipboard.writeText(link); done = true; } catch (e) {}
  }
  el.keyMsg.textContent = done
    ? "키 " + n + "개 링크를 만들었습니다. 카카오톡 «나와의 채팅» 으로만 보내고, 넣은 뒤 메시지를 지우십시오." +
      " 복사로 넘어갔다면 클립보드 기록도 지우십시오."
    : "보내기·복사가 막혔습니다. 아래 «키 받기» 칸에 링크를 넣어두었으니 길게 눌러 복사하십시오.";
  if (!done) el.keyRecvIn.value = link;
};

el.keyRecv.onclick = () => {
  const s = el.keyRecvIn.value.trim();
  if (!s){ el.keyMsg.textContent = "받은 링크를 위 칸에 붙여넣으십시오."; return; }
  let keys = null;
  try { keys = parseKeyLink(s); }
  catch (e) { el.keyMsg.textContent = (e && e.message) || "키 링크를 읽지 못했습니다."; return; }
  el.keyRecvIn.value = "";
  if (importKeys(keys)) el.keyMsg.textContent = "키 " + Object.keys(keys).length + "개를 넣었습니다.";
};

window.addEventListener("hashchange", importFromHash);

el.checkUpdate.onclick = async () => {
  el.verMsg.textContent = " 확인 중…";
  try {
    // ask the server directly, bypassing every cache
    const res = await fetch("app.js?t=" + Date.now(), { cache: "no-store" });
    const txt = await res.text();
    const m = /APP_VERSION\s*=\s*"([^"]+)"/.exec(txt);
    const latest = m ? m[1] : null;
    if (!latest){ el.verMsg.textContent = " 확인하지 못했습니다."; return; }
    if (latest === APP_VERSION){ el.verMsg.textContent = " 최신입니다 (" + latest + ")"; return; }
    el.verMsg.textContent = " 새 버전 " + latest + " — 적용합니다…";
    if (swReg) { try { await swReg.update(); } catch (e) {} }
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    } catch (e) {}
    setTimeout(() => location.reload(), 600);
  } catch (e) {
    el.verMsg.textContent = " 확인 실패 — 인터넷을 확인하십시오.";
  }
};

el.sendKakao.onclick = sendDailyNote;
el.openUsage.onclick = el.meter.onclick = () => { refreshUsageDialog(); openDlg(el.usage); };
el.closeUsage.onclick = () => closeDlg(el.usage);
el.exportBtn.onclick = exportLog;
el.resetUsage.onclick = () => {
  if (!confirm("오늘과 이번 달 사용량 집계를 0으로 되돌립니다. 대화 기록은 지워지지 않습니다.")) return;
  try { localStorage.removeItem("interp.usage"); } catch (e) {}
  refreshMeter(); refreshUsageDialog();
};

el.mic.onclick = () => { if (busy) return; recording ? stopRecording() : startRecording("interpret"); };
/* Claude first: the button says which language is about to be spoken */
const pairTap = (lang) => () => {
  if (busy) return;
  if (stt || recording){ stopRecording(); return; }
  startRecording("interpret", lang);
};
if (el.micKo) el.micKo.onclick = pairTap("ko");
if (el.micEs) el.micEs.onclick = pairTap("es");

function autoGrow(){
  el.textIn.style.height = "auto";
  el.textIn.style.height = Math.min(120, el.textIn.scrollHeight) + "px";
}
el.textIn.addEventListener("input", autoGrow);
el.textSend.onclick = translateTyped;
el.textIn.addEventListener("keydown", (e) => {
  // Enter sends; Shift+Enter makes a new line
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing){ e.preventDefault(); translateTyped(); }
});

document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && e.target === document.body){
    e.preventDefault();
    (el.mic.hidden && el.micKo ? (stt && stt.lang === "es" ? el.micEs : el.micKo) : el.mic).click();
  }
});

/* ---------------- PWA ---------------- */

let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installPrompt = e;
  const bar = document.createElement("div");
  bar.className = "card";
  bar.style.cssText = "display:flex;align-items:center;gap:10px;padding:13px 15px";
  bar.innerHTML = '<div style="flex:1;font-size:13.5px;line-height:1.5">앱으로 설치하면 아이콘으로 바로 열 수 있습니다.</div>' +
                  '<button class="mini" id="doInstall">설치</button>' +
                  '<button class="mini" id="noInstall">나중에</button>';
  el.errBox.after(bar);
  bar.querySelector("#doInstall").onclick = async () => {
    bar.remove();
    try { installPrompt.prompt(); await installPrompt.userChoice; } catch (err) {}
    installPrompt = null;
  };
  bar.querySelector("#noInstall").onclick = () => bar.remove();
});

const secureCtx = location.protocol === "https:" ||
                  location.hostname === "localhost" || location.hostname === "127.0.0.1";

/* Updates land by themselves. When a new service worker takes control we
   reload — but never in the middle of a recording or a translation, or the
   user loses the sentence they were saying. */
let swReg = null, reloadPending = false, reloading = false;

/* Writes to IndexedDB that have not finished. lesson.js raises this around the
   lesson store, so a reload cannot land between "the answer is on screen" and
   "the answer is saved" and quietly lose it. Capped, because a wedged write must
   not block updates for ever. */
let savesInFlight = 0;
let reloadWaitUntil = 0;
const RELOAD_SAVE_WAIT_MS = 5000;
function beginSave(){ savesInFlight++; }
function endSave(){
  if (savesInFlight > 0) savesInFlight--;
  if (!savesInFlight) flushPendingReload();
}

function reloadHeld(){
  if (recording || busy) return true;
  if (savesInFlight > 0 && Date.now() < reloadWaitUntil) return true;
  return false;
}

function reloadForUpdate(){
  if (reloading) return;
  /* the deadline is set on the first refusal, so waiting is bounded from the
     moment the update actually wanted to land */
  if (!reloadPending && savesInFlight > 0) reloadWaitUntil = Date.now() + RELOAD_SAVE_WAIT_MS;
  if (reloadHeld()){
    reloadPending = true;
    setStatus(savesInFlight > 0 && !recording && !busy
      ? "업데이트 준비됨 — 저장이 끝나면 적용됩니다"
      : "업데이트 준비됨 — 이 문장 끝나면 적용됩니다");
    /* nothing else will wake this up if the write never finishes */
    setTimeout(flushPendingReload, RELOAD_SAVE_WAIT_MS + 50);
    return;
  }
  reloading = true;
  location.reload();
}
function flushPendingReload(){ if (reloadPending && !reloadHeld()) reloadForUpdate(); }

if ("serviceWorker" in navigator && secureCtx){
  navigator.serviceWorker.addEventListener("controllerchange", reloadForUpdate);

  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").then((reg) => {
      swReg = reg;
      // an update that installed while the page was open
      reg.addEventListener("updatefound", () => {
        const sw = reg.installing;
        if (!sw) return;
        sw.addEventListener("statechange", () => {
          if (sw.state === "installed" && navigator.serviceWorker.controller) reloadForUpdate();
        });
      });
    }).catch(() => {});
  });

  // check for a new version whenever the app is brought back to the front
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && swReg){
      swReg.update().catch(() => {});
      flushPendingReload();
    }
  });
  window.addEventListener("focus", () => { if (swReg) swReg.update().catch(() => {}); });
}

/* ---------------- boot ---------------- */

persist();
refreshMeter();
showWelcome();
refreshMicUi();

if (!hasAnyKey()){
  setStatus("API 키를 먼저 넣어주십시오");
  openSettings();
}
/* a key link (#import=…). Taken off the address bar at once; the question
   waits until lesson.js has loaded, so a Cloud TTS key lands in its settings
   object rather than being overwritten by it */
if (/^#import=/.test(location.hash || "")){
  const keyHash = location.hash;
  try { history.replaceState(null, "", location.pathname + location.search); } catch (e) {}
  const runImport = () => {
    let keys = null;
    try { keys = parseKeyLink(keyHash); }
    catch (e) { alert((e && e.message) || "키 링크를 읽지 못했습니다."); return; }
    importKeys(keys);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", runImport);
  else setTimeout(runImport, 0);
}
if ((!navigator.mediaDevices || !window.MediaRecorder) && !useStt()){
  showError("이 브라우저는 녹음을 지원하지 않습니다. 크롬 또는 사파리 최신 버전에서 열어주십시오.");
}
