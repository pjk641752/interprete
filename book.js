"use strict";

/* ============================================================
   📘 교재 복습 — textbook review by book code (fmt "book1")

   The printed book (one day per code: MX-D01, MX-D02, …) is also kept as
   data in book/*.json. This file turns one day, one week, or «오늘 복습»
   (the day last studied plus a few items from 1, 3, 7 and 14 days before)
   into a listening lesson built entirely in code — no AI call. The only
   cost is the TTS.

   It reuses lesson.js as it is: lessonPart / partsJoin for the plan, the
   chime and tick cues, lessonSynthesize for the mp3, the device player,
   the script view, resume, loop, «고품질 음성으로 바꾸기», and a normal
   saved-lesson record (key "book-…"), so 📚 lists it and a replay is free.

   It never touches the course state (interp.newWords, interp.grammar,
   interp.taught): the record carries no `curriculum` and curriculumCommit
   is never called from here.

   Loads after lesson.js and uses its globals.
   ============================================================ */

const BOOK_FMT = "book1";
const BOOK_INDEX_URL = "book/index.json";
const BOOK_KEY_PREFIX = "book-";
const BOOK_PICK_KEY = "interp.bookPick";
const BOOK_PERSONS = ["yo", "tú", "él", "nosotros", "ellos"];
/* a review day's drill names the person in Korean */
const BOOK_PERSON_KO = { "나": "yo", "저": "yo", "너": "tú", "그": "él", "그녀": "ella", "당신": "usted",
                         "우리": "nosotros", "그들": "ellos", "그녀들": "ellas", "당신들": "ustedes", "너희": "ustedes" };
const BOOK_TENSES = [["pres", "현재"], ["past", "과거"]];
const BOOK_SPACED_BACK = [1, 3, 7, 14];
const BOOK_SPACED_PER_DAY = 3;          // «a few» items from each earlier day
const BOOK_SPACED_SOLO = 6;             // …when the day itself is not in the app yet
const BOOK_VERB_DRILLS = 10;            // per day and per round
const BOOK_MAX_LEVEL = 30;              // extra rounds that fill a short day
const BOOK_FRACTIONS = Array.from({ length: 20 }, (_, i) => Math.round((1 - i * 0.05) * 100) / 100);  // 1 … 0.05
const BOOK_RANGE = 0.1;                 // ±10% of the target counts as fitting

/* Pauses, seconds. The lesson's call-and-response constants (Q) where one exists. */
const BQ = {
  wordThink: Q.think2,                  // a meaning, then 2 s to say the Spanish
  sentThink: Q.think3,                  // a sentence, 3 s
  spacedThink: Q.think2,
  verbThink: 1.2,                       // «yo, 과거» → 1–1.5 s → the form
  answer: Q.afterAns,
  line: Q.line, lineKo: Q.lineKo, role: Q.role, say: Q.say, lead: Q.lead
};

/* ---------------- text: markup out, one language per voice ---------------- */

/* The book's display markup: [음절] stressed syllable, {스페인어} bold Spanish,
   ((발음)) a pronunciation in Hangul, **굵게**, and any HTML tag (<u>…</u>
   inside a word leaves no gap). The pronunciation goes entirely. */
function bookStrip(s){
  return String(s == null ? "" : s)
    .replace(/<\s*(?:br|\/p|p|\/div|div|\/li|li)\b[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/\(\([^)]*\)\)/g, " ")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/\[([^\]]*)\]/g, "$1")
    .replace(/\{([^}]*)\}/g, "$1")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
}
/* what the screen shows: markup gone, the ___ blank kept */
const bookShow = (s) => bookStrip(s);
/* what the Spanish voice reads ("" when nothing Spanish is left) */
function bookEsSay(s){
  const t = speakClean(bookStrip(s).replace(/_{2,}/g, " "), true);
  return LATIN_CH.test(t) ? t : "";
}
/* What the Korean voice reads: never a Latin letter (a line that still has
   one after cleaning is not read at all). «___(이)에요» is a blank for a name. */
function bookKoSay(s){
  const t0 = bookStrip(s)
    .replace(/_{2,}\s*\(이\)\s*에요/g, "아무개예요")
    .replace(/_{2,}\s*\(이\)/g, "아무개이")
    .replace(/_{2,}/g, "아무개");
  const t = speakClean(t0, false);
  if (!hasKo(t) || LATIN_CH.test(t)) return "";
  return /[.?!]$/.test(t) ? t : t + ".";
}
/* a short meaning for a verb: «상태·위치 (~하다, 있다)» → «상태·위치» */
const bookShortKo = (s) => bookStrip(s).split(/\s+·\s+/)[0].replace(/\([^()]*\)/g, " ").replace(/\s+/g, " ").trim();
/* a Korean line reduced to its letters, to find the same sentence elsewhere in the book */
const bookKoKey = (s) => bookStrip(s).replace(/\([^()]*\)/g, "").replace(/_{2,}/g, "").replace(/[^가-힣0-9]/g, "");

/* ---------------- the data ---------------- */

const bookArr = (v) => (Array.isArray(v) ? v : []);
/* [es, pr, ko] or { es, ko }: the pronunciation in the middle is never kept */
function bookPair(x){
  if (Array.isArray(x)) return { es: cleanStr(x[0]), ko: cleanStr(x.length >= 3 ? x[2] : x[1]) };
  const o = asObj(x);
  return o ? { es: cleanStr(o.es), ko: cleanStr(o.ko || o.m) } : { es: "", ko: "" };
}
function bookVerbForm(s){
  const t = cleanStr(s);
  const form = cleanStr(t.split("|")[0]).replace(/^!+/, "").trim();
  return { form: form, irregular: /^!/.test(t) };
}
const bookOk = (x) => !!(x && bookEsSay(x.es) && bookKoSay(x.ko));

/* One day of the book, normalised. Unknown keys are ignored, any expected
   key may be missing, and no count is assumed: the file grows. A review day
   ("type": "review") has `recall` (a Korean line and the day it came from)
   and `drill` ([person, tense, verb, form]) instead of a scene and lists. */
function bookDay(raw, week){
  const o = asObj(raw);
  if (!o) return null;
  const code = cleanStr(o.code);
  const n = parseInt(String(o.day == null ? "" : o.day), 10) || parseInt((code.match(/(\d+)\s*$/) || [])[1], 10);
  if (!code || !(n > 0)) return null;
  const dialogue = bookArr(o.dialogue).map((x) => {
    if (Array.isArray(x)) return { who: cleanStr(x[0]), es: cleanStr(x[1]), ko: cleanStr(x.length >= 4 ? x[3] : x[2]) };
    const d = asObj(x);
    return d ? { who: cleanStr(d.who || d.role), es: cleanStr(d.es), ko: cleanStr(d.ko) } : null;
  }).filter(bookOk);
  const item = (kind) => (x) => {
    const w = asObj(x);
    if (!w) return null;
    const ex = bookPair(w.ex);
    return { kind: kind, es: cleanStr(w.es), ko: cleanStr(w.m || w.ko), tip: cleanStr(w.tip || w.y),
             ex: bookOk(ex) ? ex : null };
  };
  /* numbers [digit, es, pr] and weekdays [월, lunes, pr] are words too */
  const listOf = (key, badge, koOf) => bookArr(o[key]).map((x) => (Array.isArray(x) && x.length >= 2
    ? { kind: "word", es: cleanStr(x[1]), ko: koOf(cleanStr(x[0])), tip: "", ex: null, badge: badge } : null)).filter(bookOk);
  const words = bookArr(o.words).map(item("word")).filter(bookOk)
    .concat(listOf("numbers", "숫자", (k) => k), listOf("days7", "요일", (k) => (/요일$/.test(k) ? k : k + "요일")));
  const expr = bookArr(o.expr).map(item("expr")).filter(bookOk);
  const verbs = bookArr(o.verbs).map((x) => {
    const v = asObj(x);
    if (!v || !bookEsSay(v.inf)) return null;
    const forms = {};
    for (const t of BOOK_TENSES){
      const list = bookArr(v[t[0]]).map(bookVerbForm);
      if (list.length >= BOOK_PERSONS.length) forms[t[0]] = list.slice(0, BOOK_PERSONS.length);
    }
    return Object.keys(forms).length ? { inf: cleanStr(v.inf), ko: cleanStr(v.m), forms: forms } : null;
  }).filter(Boolean);
  const sents = bookArr(o.sentences).map((x) => {
    const s = asObj(x);
    return s ? { es: cleanStr(s.es), ko: cleanStr(s.ko) } : null;
  }).filter(bookOk);
  /* the review day's own drill: [person, tense, verb, form] */
  const drills = bookArr(o.drill).map((x) => {
    if (!Array.isArray(x) || x.length < 4) return null;
    const pk = cleanStr(x[0]), tk = cleanStr(x[1]);
    const person = BOOK_PERSON_KO[pk] || (LATIN_CH.test(pk) ? pk : "");
    const tense = BOOK_TENSES.find((t) => t[1] === tk);
    const d = { inf: cleanStr(x[2]), person: person, tense: tense ? tense[0] : tk, tenseKo: tk,
                form: bookVerbForm(x[3]).form, irregular: false };
    return person && bookEsSay(d.inf) && bookEsSay(d.form) && bookKoSay(tk) ? d : null;
  }).filter(Boolean);
  /* recall lines are resolved against the other days in bookFrom */
  const recallRaw = bookArr(o.recall).map((x) => (Array.isArray(x)
    ? { ko: cleanStr(x[0]), ref: cleanStr(x[1]) }
    : asObj(x) ? { ko: cleanStr(x.ko), ref: cleanStr(x.day || x.ref), es: cleanStr(x.es) } : null))
    .filter((x) => x && bookKoSay(x.ko));
  return { code: code, n: n, week: week, title: cleanStr(o.title), scene: cleanStr(o.scene), review: o.type === "review",
           dialogue: dialogue, words: words, expr: expr, verbs: verbs, sents: sents, drills: drills,
           recallRaw: recallRaw, recall: [] };
}

/* «네? 뭐라고요? (공손히)», D01 → the Spanish the book taught for it that day */
function bookResolveRecall(day, byCode){
  const out = [];
  for (const r of day.recallRaw){
    if (r.es && bookEsSay(r.es)){ out.push({ es: r.es, ko: r.ko, from: r.ref }); continue; }
    const src = Object.keys(byCode).map((c) => byCode[c])
      .find((d) => d !== day && r.ref && d.code.slice(-r.ref.length) === r.ref);
    if (!src) continue;
    const want = bookKoKey(r.ko);
    const pool = [].concat(src.sents, src.expr, src.words, src.dialogue,
                           [].concat(src.words, src.expr).map((w) => w.ex).filter(Boolean));
    const hit = want && pool.find((x) => bookKoKey(x.ko) === want);
    if (hit) out.push({ es: hit.es, ko: r.ko, from: src.code });
  }
  return out;
}

/* Several week files → one book. `files` are the parsed JSONs in index order. */
function bookFrom(files){
  const byCode = {}, byN = {}, weeks = [], versions = [];
  let name = "";
  for (const f of bookArr(files)){
    const o = asObj(f);
    if (!o) continue;
    const week = Number(o.week) || weeks.length + 1;
    if (!name) name = cleanStr(o.book);
    if (o.version != null) versions.push(week + ":" + String(o.version));
    const days = bookArr(o.days).map((d) => bookDay(d, week)).filter(Boolean);
    for (const d of days){ byCode[d.code] = d; byN[d.n] = d; }
    if (days.length) weeks.push({ week: week, codes: days.map((d) => d.code) });
  }
  for (const c of Object.keys(byCode)) byCode[c].recall = bookResolveRecall(byCode[c], byCode);
  const days = Object.keys(byN).map(Number).sort((a, b) => a - b).map((n) => byN[n]);
  const prefix = days.length ? days[0].code.replace(/\d+\s*$/, "") : "D";
  return { name: name, days: days, byCode: byCode, byN: byN, weeks: weeks, prefix: prefix,
           version: versions.join(",") };
}

const bookCodeOf = (book, n) => (book.byN[n] ? book.byN[n].code : book.prefix + String(n).padStart(2, "0"));
const bookHasContent = (d) => !!(d.dialogue.length || d.words.length || d.expr.length || d.verbs.length ||
                                 d.sents.length || d.drills.length || d.recall.length);

let bookCache = null;
async function bookLoad(){
  if (bookCache) return bookCache;
  const get = async (url) => {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) throw new Error(url + " — " + r.status);
    return r.json();
  };
  const idx = await get(BOOK_INDEX_URL);
  const list = bookArr(asObj(idx) ? idx.weeks : idx);
  const files = [];
  for (const w of list){
    const file = typeof w === "string" ? w : asObj(w) ? cleanStr(w.file) : "";
    /* only a plain file name inside book/ */
    if (!/^[A-Za-z0-9_.-]+\.json$/.test(file)) continue;
    files.push(await get("book/" + file));
  }
  const book = bookFrom(files);
  if (!book.days.length) throw new Error("교재 자료가 비어 있습니다.");
  bookCache = book;
  return book;
}

/* ---------------- what was picked ---------------- */

/* mode "day" (value: a code), "week" (value: a week number) or "today"
   (value: the day number last studied). Returns null for a choice that
   does not exist. */
function bookSelect(book, mode, value){
  if (mode === "day"){
    const d = book.byCode[String(value)];
    return d && bookHasContent(d) ? { mode: mode, id: d.code, label: "교재 " + d.code, days: [d], main: d, spaced: [] } : null;
  }
  if (mode === "week"){
    const w = book.weeks.find((x) => String(x.week) === String(value));
    if (!w) return null;
    const days = w.codes.map((c) => book.byCode[c]).filter((d) => d && bookHasContent(d));
    if (!days.length) return null;
    return { mode: mode, id: "W" + w.week,
             label: "교재 " + w.week + "주차 (" + days[0].code + "~" + days[days.length - 1].code + ")",
             days: days, main: null, spaced: [] };
  }
  if (mode === "today"){
    const n = Math.round(Number(value));
    if (!(n > 0)) return null;
    const main = book.byN[n] && bookHasContent(book.byN[n]) ? book.byN[n] : null;
    const spaced = BOOK_SPACED_BACK.map((k) => ({ back: k, day: book.byN[n - k] })).filter((x) => x.day && bookHasContent(x.day));
    if (!main && !spaced.length) return null;
    return { mode: mode, id: "T" + n, label: "교재 오늘 복습 · " + bookCodeOf(book, n),
             days: main ? [main] : [], main: main, spaced: spaced, n: n };
  }
  return null;
}

/* a small seeded generator: the same choice gives the same plan */
function bookRng(seed){
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function bookShuffle(list, rnd){
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--){ const j = Math.floor(rnd() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}
function bookSeed(s){
  let h = 2166136261;
  for (let i = 0; i < s.length; i++){ h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/* Every person × tense × verb of the day, in a mixed order: the verbs take
   turns, the tense swaps, the persons are shuffled; irregular forms come a
   little earlier. A review day's own drill lines go first. */
function bookVerbDrills(day, rnd){
  const pools = day.verbs.map((v) => {
    const all = [];
    for (const t of BOOK_TENSES){
      const forms = v.forms[t[0]];
      if (!forms) continue;
      forms.forEach((f, k) => {
        if (bookEsSay(f.form)) all.push({ inf: v.inf, person: BOOK_PERSONS[k], tense: t[0], tenseKo: t[1],
                                          form: f.form, irregular: f.irregular, w: rnd() - (f.irregular ? 0.6 : 0) });
      });
    }
    return all.sort((a, b) => a.w - b.w);
  });
  const out = day.drills.slice();
  let lastTense = "";
  while (pools.some((p) => p.length)){
    for (const p of pools){
      if (!p.length) continue;
      let k = p.findIndex((d) => d.tense !== lastTense);
      if (k < 0) k = 0;
      const d = p.splice(k, 1)[0];
      lastTense = d.tense;
      out.push(d);
    }
  }
  return out;
}

/* the quiz items a day offers to someone reviewing it later */
const bookQuizPool = (d) => ({ sent: d.sents.concat(d.recall), expr: d.expr, word: d.words.filter((w) => !w.badge) });

/* a few items from each earlier day: a sentence, an expression, a word first */
function bookSpacedItems(sel, perDay, rnd){
  const out = [];
  for (const s of sel.spaced){
    const d = s.day, q = bookQuizPool(d);
    const sent = bookShuffle(q.sent, rnd), expr = bookShuffle(q.expr, rnd), word = bookShuffle(q.word, rnd);
    const order = [], seen = new Set();
    const put = (x) => { const k = x && foldEs(x.es); if (x && !seen.has(k)){ seen.add(k); order.push(x); } };
    put(sent[0]); put(expr[0]); put(word[0]);
    for (const x of [].concat(sent, expr, word)) put(x);
    for (const x of order.slice(0, perDay)) out.push({ es: x.es, ko: x.ko, from: d.code, back: s.back });
  }
  return out;
}

/* ---------------- the plan ---------------- */

const bookKeep = (list, f) => (list.length ? list.slice(0, Math.max(1, Math.round(list.length * f))) : []);

/* The extra rounds, in the order they are added to a day that is shorter
   than the time. Each is active recall again in a new order; the cycle
   starts over (with new shuffles, the next verb forms) when it runs out. */
const BOOK_ROUNDS = [
  { id: "words",  title: "단어 다시",        lead: "단어 한 바퀴 더. 뜻을 들으면 바로 스페인어로 말해 보세요. 순서를 섞었어요." },
  { id: "verbs",  title: "동사 다시",        lead: "동사 한 바퀴 더, 이번엔 다른 형태로요." },
  { id: "sents",  title: "문장 다시",        lead: "문장 한 바퀴 더. 한국어를 듣고 먼저 말해 보세요." },
  { id: "shadow", title: "장면 따라 하기",   lead: "장면 따라 하기. 한 줄씩 듣고 그대로 따라 해 보세요." },
  { id: "role",   title: "장면 거꾸로",      lead: "이번엔 장면을 거꾸로 가요. 한국어 대사를 들으면 스페인어로 먼저 말해 보세요." },
  { id: "ex",     title: "예문 다시",        lead: "예문으로 한 번 더. 한국어를 들으면 스페인어로 말해 보세요." },
  { id: "listen", title: "듣고 뜻 떠올리기", lead: "이번엔 반대로, 스페인어를 들으면 한국어 뜻을 먼저 떠올려 보세요." },
  { id: "spaced", title: "지난 날 다시",     lead: "지난 날 것도 한 번 더 떠올려 볼게요." }
];

/* One fitting. `f` keeps that share of each kind of item (at least one);
   `level` adds that many rounds after the main pass. */
function bookParts(sel, book, f, level, seed){
  const parts = [];
  const stats = { words: 0, expr: 0, verbs: 0, sentences: 0, recall: 0, spaced: 0, rounds: 0 };
  parts.stats = stats;
  let num = 0;
  const part = (id, title) => { num++; return lessonPart({ id: id, title: circNum(num) + " " + title }); };
  const say = (p, ko, pause, extra) => {
    const s = bookKoSay(ko);
    if (!s) return;
    const g = p.row("say", { ko: bookShow(ko) });
    p.seg(g, "ko", s, pause == null ? BQ.lead : pause, extra);
  };
  /* a week at its shortest keeps the start of each day's scene (4 lines at least);
     a single day's scene is never cut */
  const sceneOf = (d) => (sel.mode === "week" && f < 1
    ? d.dialogue.slice(0, Math.max(Math.min(4, d.dialogue.length), Math.round(d.dialogue.length * f))) : d.dialogue);
  const sceneLines = (p, d, badge) => {
    for (const l of sceneOf(d)){
      const g = p.row("pair", { es: bookShow(l.es), ko: bookShow(l.ko), role: l.who || undefined, badge: badge });
      p.seg(g, "es", bookEsSay(l.es), BQ.line);
    }
  };
  /* (b) Korean → 2 s → Spanish, Spanish again → its example, Spanish then Korean */
  const wordBlock = (p, x) => {
    const es = bookEsSay(x.es);
    const g = p.row("pair", { es: bookShow(x.es), ko: bookShow(x.ko) + (x.tip ? " — " + bookShow(x.tip) : ""),
                              quiz: true, badge: x.badge || (x.kind === "expr" ? "표현" : undefined), cr: CR_SAY });
    p.seg(g, "ko", bookKoSay(x.ko), BQ.wordThink);
    p.seg(g, "es", es, repGap(es), { cue: "tick" });
    p.seg(g, "es", es, repGap(es));
    if (x.ex){
      const ge = p.row("pair", { es: bookShow(x.ex.es), ko: bookShow(x.ex.ko), badge: "예문" });
      p.seg(ge, "es", bookEsSay(x.ex.es), BQ.line);
      p.seg(ge, "ko", bookKoSay(x.ex.ko), BQ.lineKo);
    }
    stats[x.kind === "expr" ? "expr" : "words"]++;
  };
  /* (c) «estar, yo» «과거» → 1.2 s → the form */
  const drill = (p, d, count) => {
    const gp = p.row("say", { ko: d.inf + " · " + d.person + " · " + d.tenseKo });
    p.seg(gp, "es", bookEsSay(d.inf + ", " + d.person), BQ.role);
    p.seg(gp, "ko", bookKoSay(d.tenseKo), BQ.verbThink);
    const ga = p.row("pair", { es: d.form, ko: d.inf + " · " + d.person + " · " + d.tenseKo, quiz: true,
                               badge: d.irregular ? "불규칙" : undefined, cr: CR_FAST });
    p.seg(ga, "es", bookEsSay(d.form), BQ.answer, { cue: "tick" });
    if (count) stats.verbs++;
  };
  /* (d) Korean → 3 s → Spanish slow → Spanish normal */
  const sentBlock = (p, s) => {
    const es = bookEsSay(s.es);
    const g = p.row("pair", { es: bookShow(s.es), ko: bookShow(s.ko), quiz: true, cr: CR_SAY });
    p.seg(g, "ko", bookKoSay(s.ko), BQ.sentThink);
    p.seg(g, "es", es, BQ.line, { cue: "tick", rate: SLOW_RATE });
    p.seg(g, "es", es, repGap(es));
    stats.sentences++;
  };
  /* (e) and the rounds: Korean → think → Spanish, then a beat to say it again */
  const quiz = (p, x, think, badge, after) => {
    const es = bookEsSay(x.es);
    const g = p.row("pair", { es: bookShow(x.es), ko: bookShow(x.ko), quiz: true, badge: badge, cr: CR_SAY });
    p.seg(g, "ko", bookKoSay(x.ko), think);
    p.seg(g, "es", es, after || BQ.answer, { cue: "tick" });
  };

  const rnd = bookRng(seed);
  const drills = new Map(), drillAt = new Map();
  for (const d of sel.days){ drills.set(d, bookVerbDrills(d, rnd)); drillAt.set(d, 0); }
  const takeDrills = (d, n) => {
    const all = drills.get(d), a = drillAt.get(d);
    const out = all.slice(a, a + n);
    drillAt.set(d, a + out.length);
    return out;
  };
  const nDrill = (d) => (drills.get(d).length ? Math.max(1, Math.round(BOOK_VERB_DRILLS * f)) : 0);
  const spaced = bookKeep(bookSpacedItems(sel, sel.main ? BOOK_SPACED_PER_DAY : BOOK_SPACED_SOLO, rnd), f);
  const kept = new Map();
  for (const d of sel.days){
    kept.set(d, { words: bookKeep(d.words, f), expr: bookKeep(d.expr, f), sents: bookKeep(d.sents, f),
                  recall: bookKeep(d.recall, f) });
  }
  const verbIntro = (p, d) => {
    for (const v of d.verbs){
      const g = p.row("pair", { es: v.inf, ko: bookShow(v.ko), badge: "동사" });
      p.seg(g, "es", bookEsSay(v.inf), BQ.role);
      p.seg(g, "ko", bookKoSay(bookShortKo(v.ko)), BQ.say);
    }
  };
  const VERB_LEAD = "동사 반사 훈련이에요. 동사와 사람, 그리고 현재인지 과거인지 들으면, 바로 그 형태를 말해 보세요.";
  const WORD_LEAD = "이제 단어와 표현이에요. 한국어 뜻을 들으면, 2초 안에 스페인어로 먼저 말해 보세요. 정답이 두 번 나오면 따라 하세요.";
  const SENT_LEAD = "문장 말하기예요. 한국어를 듣고 3초 안에 스페인어로 말해 보세요. 그다음 천천히 한 번, 보통 속도로 한 번 나오면 따라 하세요.";
  const RECALL_LEAD = "기억해서 말하기예요. 한국어를 들으면 3초 안에 스페인어로 말해 보세요.";
  const single = sel.mode !== "week";
  const main = single ? sel.main : null;
  const recallBlock = (p, x) => { quiz(p, x, BQ.sentThink, x.from, repGap(bookEsSay(x.es))); stats.recall++; };

  if (single){
    /* (a) the scene in Spanish only — or, on a review day, just the opening */
    const a = part("scene", main && main.dialogue.length ? "장면 듣기" : "시작");
    if (main){
      say(a, "교재 복습이에요. " + ordKo(main.n) + " 날, " + main.title + ".", BQ.lead, { cue: "chime" });
      if (main.dialogue.length){
        say(a, "먼저 오늘 장면을 스페인어로만 들어 보세요. 다 못 알아들어도 괜찮아요.", BQ.say);
        sceneLines(a, main);
      }
    } else {
      say(a, "교재 오늘 복습이에요. 지난 날 배운 것을 떠올려 볼게요.", BQ.lead, { cue: "chime" });
    }
    parts.push(a);
    if (main){
      const k = kept.get(main);
      if (k.words.length || k.expr.length){
        const p = part("words", "단어·표현");
        say(p, WORD_LEAD, BQ.lead, { cue: "chime" });
        for (const x of k.words.concat(k.expr)) wordBlock(p, x);
        parts.push(p);
      }
      if (drills.get(main).length){
        const p = part("verbs", "동사 반사");
        say(p, VERB_LEAD, BQ.lead, { cue: "chime" });
        verbIntro(p, main);
        for (const x of takeDrills(main, nDrill(main))) drill(p, x, true);
        parts.push(p);
      }
      if (k.sents.length){
        const p = part("sents", "문장 말하기");
        say(p, SENT_LEAD, BQ.lead, { cue: "chime" });
        for (const s of k.sents) sentBlock(p, s);
        parts.push(p);
      }
      if (k.recall.length){
        const p = part("recall", "기억해서 말하기");
        say(p, RECALL_LEAD, BQ.lead, { cue: "chime" });
        for (const x of k.recall) recallBlock(p, x);
        parts.push(p);
      }
    }
    if (spaced.length){
      const p = part("spaced", "지난 날 복습");
      say(p, "지난 날 복습이에요. 한국어를 들으면 2초 안에 스페인어로 말해 보세요.", BQ.lead, { cue: "chime" });
      for (const x of spaced){ quiz(p, x, BQ.spacedThink, x.from); stats.spaced++; }
      parts.push(p);
    }
  } else {
    /* a week: each day is a chapter — its scene once, then its items */
    sel.days.forEach((d, i) => {
      const p = part("d" + d.n, d.code + " · " + d.title);
      const k = kept.get(d);
      if (i === 0) say(p, "교재 복습이에요. " + sel.days.length + "일 치를 한 번에 돌아볼게요.", BQ.lead, { cue: "chime" });
      say(p, ordKo(d.n) + " 날, " + d.title + "." + (d.dialogue.length ? " 먼저 장면이에요." : ""), BQ.lead,
          i === 0 ? undefined : { cue: "chime" });
      sceneLines(p, d);
      if (k.words.length || k.expr.length) say(p, "단어와 표현. 뜻을 들으면 먼저 말해 보세요.", BQ.say);
      for (const x of k.words.concat(k.expr)) wordBlock(p, x);
      if (drills.get(d).length){
        say(p, "동사예요. 사람과 시제를 들으면 바로 형태를 말해 보세요.", BQ.say);
        for (const x of takeDrills(d, nDrill(d))) drill(p, x, true);
      }
      if (k.sents.length) say(p, "문장이에요. 한국어를 듣고 3초 안에 말해 보세요.", BQ.say);
      for (const s of k.sents) sentBlock(p, s);
      if (k.recall.length) say(p, RECALL_LEAD, BQ.say);
      for (const x of k.recall) recallBlock(p, x);
      parts.push(p);
    });
  }

  /* extra rounds, when the day is shorter than the time */
  const allOf = (key) => [].concat.apply([], sel.days.map((d) => kept.get(d)[key]));
  const words = allOf("words").concat(allOf("expr"));
  const exs = words.map((w) => w.ex).filter(Boolean);
  const scene = main ? main.dialogue : [];
  const run = {
    words: (p, r) => { for (const x of bookShuffle(words, r)) quiz(p, x, BQ.wordThink, "다시"); },
    verbs: (p) => { for (const d of sel.days) for (const x of takeDrills(d, nDrill(d))) drill(p, x, false); },
    sents: (p, r) => {
      for (const s of bookShuffle(allOf("sents").concat(allOf("recall")), r))
        quiz(p, s, BQ.sentThink, "다시", repGap(bookEsSay(s.es)));
    },
    shadow: (p) => {
      for (const l of scene){
        const es = bookEsSay(l.es);
        const g = p.row("pair", { es: bookShow(l.es), ko: bookShow(l.ko), role: l.who || undefined, cr: CR_REPEAT });
        p.seg(g, "es", es, repGap(es));
      }
    },
    role: (p) => { for (const l of scene) quiz(p, l, BQ.sentThink, l.who || undefined); },
    ex: (p, r) => { for (const x of bookShuffle(exs, r)) quiz(p, x, BQ.sentThink, "예문", repGap(bookEsSay(x.es))); },
    listen: (p, r) => {
      for (const x of bookShuffle(words, r)){
        const g = p.row("pair", { es: bookShow(x.es), ko: bookShow(x.ko), badge: "듣고 뜻" });
        p.seg(g, "es", bookEsSay(x.es), BQ.wordThink);
        p.seg(g, "ko", bookKoSay(x.ko), BQ.say);
      }
    },
    spaced: (p, r) => { for (const x of bookShuffle(spaced, r)) quiz(p, x, BQ.spacedThink, x.from); }
  };
  let added = 0, idle = 0;
  for (let k = 0; added < level && idle < BOOK_ROUNDS.length; k++){
    const def = BOOK_ROUNDS[k % BOOK_ROUNDS.length];
    const p = lessonPart({ id: "r" + k, title: "" });
    say(p, def.lead, BQ.lead, { cue: "chime" });
    const before = p.segs.length;
    run[def.id](p, bookRng(seed + 7 * (k + 1)));
    if (p.segs.length === before){ idle++; continue; }
    idle = 0;
    num++;
    p.part.title = circNum(num) + " " + def.title;
    parts.push(p);
    added++;
  }
  stats.rounds = added;

  /* (f) the scene again, then goodbye */
  const z = part("scene2", main && main.dialogue.length ? "장면 다시" : "마무리");
  if (main && main.dialogue.length){
    say(z, "마지막으로 오늘 장면을 다시 들어 보세요. 처음보다 훨씬 잘 들릴 거예요.", BQ.lead, { cue: "chime" });
    sceneLines(z, main, "다시 듣기");
    say(z, "오늘 교재 복습은 여기까지예요. 수고하셨어요.", BQ.lead);
  } else {
    say(z, "오늘 교재 복습은 여기까지예요. 수고하셨어요.", BQ.lead, { cue: "chime" });
  }
  parts.push(z);
  return parts;
}

const bookPartsMs = (parts) => partsMs(parts) + Math.max(0, parts.length - 1) * Q.section * 1000;

/* The lesson record's `lesson`. The fitting keeps every item when it can and
   adds rounds to a short day; it trims the words, verbs, sentences and
   review items in proportion only when the full set runs over. The scene
   is never trimmed. */
function bookBuild(sel, book, minutes){
  const min = Number(minutes == null ? lessonMinutes() : minutes) === 20 ? 20 : 10;
  const target = min * 60000, lo = target * (1 - BOOK_RANGE), hi = target * (1 + BOOK_RANGE);
  const seed = bookSeed(sel.id);
  const pick = (a, b) => (!b || (a.inRange && !b.inRange) || (a.inRange === b.inRange && a.cost < b.cost) ? a : b);
  const fit = (f, level) => {
    const parts = bookParts(sel, book, f, level, seed);
    const ms = bookPartsMs(parts);
    return { parts: parts, ms: ms, inRange: ms >= lo && ms <= hi, f: f, level: parts.stats.rounds,
             cost: Math.abs(ms - target) + parts.stats.rounds * 1500 + (1 - f) * 40000 };
  };
  /* everything once, plus as many rounds as it takes */
  let best = null;
  for (let level = 0; level <= BOOK_MAX_LEVEL; level++){
    const t = fit(1, level);
    best = pick(t, best);
    if (t.ms > hi || t.level < level) break;       // past the range, or no round left to add
  }
  /* too long even without rounds: keep a smaller share of every kind */
  if (!best.inRange && best.ms > hi){
    for (const f of BOOK_FRACTIONS.slice(1)){
      /* a share that lands short may take a round or two back on top */
      let t = null;
      for (let level = 0; level <= 3; level++){
        t = fit(f, level);
        best = pick(t, best);
        if (t.ms >= lo || t.level < level) break;
      }
      if (best.inRange && best.f === f) break;    // the largest share that fits
    }
  }
  const joined = partsJoin(best.parts);
  const titles = {};
  for (const p of best.parts) titles[p.part.id] = p.part.title;
  return {
    fmt: BOOK_FMT, minutes: min,
    date: BOOK_KEY_PREFIX + sel.id + "-" + min,
    dateLabel: sel.label, parts: titles,
    counts: Object.assign({ book: true }, best.parts.stats),
    book: { mode: sel.mode, id: sel.id, codes: sel.days.map((d) => d.code),
            spaced: sel.spaced.map((s) => s.day.code), version: book.version || "" },
    fit: { f: best.f, level: best.level, estMs: Math.round(best.ms) },
    segments: joined.segs, rows: joined.rows
  };
}

/* the characters Cloud TTS would bill: every distinct line once, as lessonSynthesize sends them */
function bookChars(lesson){
  const seen = new Set();
  let n = 0;
  for (const s of lesson.segments){
    const k = cacheKey(s);
    if (seen.has(k)) continue;
    seen.add(k);
    n += s.text.length;
  }
  return n;
}

/* ---------------- the picker ---------------- */

let bookPickBusy = false;

function bookPickGet(){
  const v = jget(BOOK_PICK_KEY, null);
  return asObj(v) ? v : {};
}
function bookPickPut(o){ jset(BOOK_PICK_KEY, Object.assign(bookPickGet(), o)); }

/* the choices of one mode, as [value, label] */
function bookChoices(book, mode){
  if (mode === "week") return book.weeks.map((w) => [String(w.week), w.week + "주차 · " + w.codes[0] + "~" + w.codes[w.codes.length - 1]]);
  const days = book.days.map((d) => [mode === "day" ? d.code : String(d.n), d.code + " · " + d.title]);
  if (mode === "today" && book.days.length){
    /* the day after the last one in the app: studied in print, not added yet */
    const n = book.days[book.days.length - 1].n + 1;
    days.push([String(n), bookCodeOf(book, n) + " · 앱에 아직 없음 (지난 날만 복습)"]);
  }
  return days;
}

async function openBook(){
  if (lessonMaking){ openDlg($("lesson")); return; }
  if (recording || stt){ setStatus("말이 끝난 뒤에 눌러주십시오"); return; }
  if (busy || lessonOpening || lessonShelfOpening || bookPickBusy){ setStatus("아직 하던 일이 끝나지 않았습니다"); return; }
  bookPickBusy = true;
  try {
    openDlg($("lesson"));
    stopPlayer();
    askShow(false);
    current = null;
    $("lTitle").textContent = "📘 교재 복습";
    $("lFoot").innerHTML = "";
    lessonMessage("교재를 읽는 중…", "");
    let book;
    try { book = await bookLoad(); }
    catch (e) {
      lessonMessage("교재를 읽지 못했습니다.", (e && e.message) || String(e));
      return;
    }
    bookPicker(book);
  } finally {
    bookPickBusy = false;
  }
}

function bookPicker(book){
  const last = bookPickGet();
  const mode = ["day", "week", "today"].indexOf(last.mode) >= 0 ? last.mode : "day";
  $("lCtl").innerHTML = "";
  lessonNotice("");
  const tab = (m, t) => '<button class="mini B-mode' + (m === mode ? " on" : "") + '" data-m="' + m + '" type="button">' + t + "</button>";
  $("lBody").innerHTML =
    '<div class="B-pick">' +
      '<div class="L-sec">무엇을 들을까요</div>' +
      '<div class="B-modes">' + tab("day", "하루") + tab("week", "한 주") + tab("today", "오늘 복습") + "</div>" +
      '<div class="B-hint" id="bHint"></div>' +
      '<select id="bValue"></select>' +
      '<div class="B-info" id="bInfo"></div>' +
      '<div class="B-go">' +
        '<button class="btn primary" id="bMake" type="button">▶ 만들어 듣기</button>' +
        '<button class="mini" id="bSaved" type="button" hidden>📚 저장된 것 듣기</button>' +
      "</div>" +
    "</div>";
  $("lFoot").innerHTML = '<button class="mini" id="lPastBtn" type="button">🗂 지난 수업</button>';
  $("lPastBtn").onclick = showPast;
  let cur = mode, check = 0;
  const HINT = {
    day: "교재 한 날을 처음부터 끝까지 복습합니다.",
    week: "한 주 치를 날마다 장면부터 짧게 돌아봅니다.",
    today: "마지막으로 공부한 날을 고르세요. 그날 전체와 1·3·7·14일 전 것을 몇 개씩 섞습니다."
  };
  const fill = () => {
    const sel = $("bValue");
    const opts = bookChoices(book, cur);
    const want = cur === "week" ? last.week : cur === "today" ? last.today : last.day;
    sel.innerHTML = opts.map((o) => '<option value="' + esc(o[0]) + '">' + esc(o[1]) + "</option>").join("");
    if (want != null && opts.some((o) => o[0] === String(want))) sel.value = String(want);
    else if (cur === "today" && opts.length > 1) sel.value = opts[opts.length - 2][0];
    $("bHint").textContent = HINT[cur];
    info();
  };
  const info = () => {
    const s = bookSelect(book, cur, $("bValue").value);
    const mine = ++check;
    $("bSaved").hidden = true;
    if (!s){ $("bInfo").textContent = "고를 수 있는 내용이 없습니다."; $("bMake").disabled = true; return; }
    $("bMake").disabled = false;
    const lesson = lessonEstimate(bookBuild(s, book, lessonMinutes()));
    const cloud = lset.engine === "cloud" && !!lset.ttsKey;
    $("bInfo").textContent = "길이 " + lessonMinutes() + "분 설정 · 예상 " + fmtClock(lesson.totalMs) + " · " +
      (cloud ? "고품질 음성 약 " + bookChars(lesson).toLocaleString("ko-KR") + "자" : "기기 음성 (요금 없음)");
    lessonLoad(lesson.date).then((rec) => {
      if (mine !== check || !rec || !rec.lesson) return;
      const b = $("bSaved");
      if (!b) return;
      b.hidden = false;
      const stale = rec.lesson.book && rec.lesson.book.version !== (book.version || "");
      b.textContent = "📚 저장된 것 듣기 (" + fmtClock(rec.lesson.totalMs || 0) + (stale ? " · 교재 바뀌기 전" : "") + ")";
      b.onclick = () => { mountLesson(rec, "", { resume: true }); };
      $("bMake").textContent = "↻ 새로 만들기";
    }).catch(() => {});
    $("bMake").textContent = "▶ 만들어 듣기";
  };
  $("lBody").querySelectorAll(".B-mode").forEach((b) => {
    b.onclick = () => {
      cur = b.getAttribute("data-m");
      $("lBody").querySelectorAll(".B-mode").forEach((x) => x.classList.toggle("on", x === b));
      fill();
    };
  });
  $("bValue").onchange = info;
  $("bMake").onclick = (ev) => {
    const s = bookSelect(book, cur, $("bValue").value);
    if (!s) return;
    const o = { mode: cur };
    o[cur] = $("bValue").value;
    bookPickPut(o);
    const btn = ev.currentTarget;
    if (btn) btn.disabled = true;
    bookMake(s, book).finally(() => { if (btn && btn.isConnected) btn.disabled = false; });
  };
  fill();
}

/* ---------------- making it ---------------- */

async function bookMake(sel, book){
  if (busy || lessonMaking){ setStatus("아직 하던 일이 끝나지 않았습니다"); return; }
  lessonMaking = true;
  try { await bookMakeRun(sel, book); }
  finally { lessonMaking = false; }
}

async function bookMakeRun(sel, book){
  const minutes = lessonMinutes();
  const lesson = bookBuild(sel, book, minutes);
  const cloud = lset.engine === "cloud" && !!lset.ttsKey;
  if (cloud){
    lessonEstimate(lesson);
    const n = bookChars(lesson);
    if (!confirm(sel.label + " 복습(약 " + fmtClock(lesson.totalMs) + ")을 고품질 음성(mp3)으로 만듭니다.\n" +
                 "음성 약 " + n.toLocaleString("ko-KR") + "자 — AI 호출은 없고 음성 요금만 듭니다. 계속할까요?")) return;
    lesson.segments.forEach((s) => { delete s.audioMs; });
  } else {
    const list = await devVoicesReady().catch(() => []);
    if (list.length && !devPickVoice("es", list) && !confirm(NO_ES_VOICE + "\n\n그래도 이대로 만들까요?")) return;
  }

  askAbandonForNewLesson();
  lessonCancelled = false;
  busy = true;
  try {
    showError("");
    let blob = null, fellErr = null;
    if (cloud){
      lessonMessage("음성을 만드는 중…", "0 / ?");
      $("lFoot").innerHTML = '<button class="mini" id="lCancel" type="button">그만두기</button>';
      $("lCancel").onclick = () => { lessonCancelled = true; cancelTts(); lessonBusySub("그만두는 중…"); };
      try {
        blob = await lessonSynthesize(lesson, (n, m) => lessonBusySub(n + " / " + m),
                                      () => lessonBusySub("오디오를 합치는 중…"));
      } catch (e) {
        if (lessonCancelled || (e && e.message === "__cancelled__")) throw e;
        fellErr = e;
        lesson.segments.forEach((s) => { delete s.audioMs; });
        delete lesson.padMs;
      }
      if (lessonCancelled) throw new Error("__cancelled__");
      if (blob) ttsFailClear();
    }
    let failNote = null;
    if (fellErr){
      const cause = ttsCause(fellErr);
      if (ttsFailRecord(cause))
        failNote = ttsFailNotice("고품질 음성을 만들지 못해 기기 음성으로 만들었습니다.", fellErr, cause.sticky);
    }
    if (!blob) lessonEstimate(lesson);

    /* a normal saved lesson: 📚 lists it, and playing it again costs nothing */
    const rec = { date: lesson.date, createdAt: lessonStamp(), engine: blob ? "cloud" : "device",
                  lesson: lesson, mp3: blob, qa: [], book: true };
    let saveNote = "";
    try { await lessonSave(rec); }
    catch (e) { saveNote = "이 복습을 기기에 저장하지 못했습니다. 지금은 들으실 수 있습니다."; }
    const text = [failNote ? failNote.text : "",
                  blob && ttsRateRefused ? "이 음성은 «느리게 읽기» 를 지원하지 않아, 느린 문장도 보통 속도로 읽습니다." : "",
                  saveNote].filter(Boolean).join("\n\n");
    mountLesson(rec, text ? (failNote ? { text: text, detail: failNote.detail } : text) : "");
    setStatus("교재 복습 준비됨 · " + fmtClock(lesson.totalMs));
  } catch (e) {
    const msg = (e && e.message) || String(e);
    if (msg === "__cancelled__"){
      closeDlg($("lesson"));
      setStatus("교재 복습 만들기를 그만뒀습니다");
    } else {
      lessonMessage("교재 복습을 만들지 못했습니다.", "", '<div class="L-err">' + esc(msg) + "</div>");
      $("lFoot").innerHTML = '<button class="mini" id="lPastBtn" type="button">🗂 지난 수업</button>';
      $("lPastBtn").onclick = showPast;
    }
  } finally {
    busy = false;
  }
}

(function wireBook(){
  const b = $("openBook");
  if (b) b.onclick = () => { openBook().catch((e) => showError((e && e.message) || String(e))); };
})();
