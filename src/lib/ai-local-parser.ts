import { INTENSITY_LEVELS, type Intensity } from "./game";
import type { AiAction, AiAssistantRequest, AiAssistantResponse, AiTaskSummary } from "./ai-types";

const BN_DIGITS: Record<string, string> = {
  "০": "0",
  "১": "1",
  "২": "2",
  "৩": "3",
  "৪": "4",
  "৫": "5",
  "৬": "6",
  "৭": "7",
  "৮": "8",
  "৯": "9",
};

export function normalizeDigits(input: string): string {
  return input.replace(/[০-৯]/g, (d) => BN_DIGITS[d] ?? d);
}

const BN_CHAR_MAP: Record<string, string> = {
  অ: "o",
  আ: "a",
  ই: "i",
  ঈ: "i",
  উ: "u",
  ঊ: "u",
  ঋ: "ri",
  এ: "e",
  ঐ: "oi",
  ও: "o",
  ঔ: "ou",
  "া": "a",
  "ি": "i",
  "ী": "i",
  "ু": "u",
  "ূ": "u",
  "ৃ": "ri",
  "ে": "e",
  "ৈ": "oi",
  "ো": "o",
  "ৌ": "ou",
  "্": "",
  "ং": "ng",
  "ঃ": "h",
  "ঁ": "",
  ৎ: "t",
  ক: "k",
  খ: "kh",
  গ: "g",
  ঘ: "gh",
  ঙ: "ng",
  চ: "ch",
  ছ: "ch",
  জ: "j",
  ঝ: "jh",
  ঞ: "n",
  ট: "t",
  ঠ: "th",
  ড: "d",
  ঢ: "dh",
  ণ: "n",
  ত: "t",
  থ: "th",
  দ: "d",
  ধ: "dh",
  ন: "n",
  প: "p",
  ফ: "f",
  ব: "b",
  ভ: "v",
  ম: "m",
  য: "j",
  র: "r",
  ল: "l",
  শ: "sh",
  ষ: "sh",
  স: "s",
  হ: "h",
  ড়: "r",
  ঢ়: "rh",
  য়: "y",
};

export function toPhoneticLatin(text: string): string {
  const normalized = normalizeDigits(text).toLowerCase();
  // Common Bengali-to-Latin cluster tweaks before char map
  const pre = normalized
    .replace(/ক্য/g, "k")
    .replace(/কো|কো/g, "ko")
    .replace(/য়ে/g, "e")
    .replace(/্যা/g, "ya")
    .replace(/্য/g, "y")
    .replace(/্র/g, "r")
    .replace(/ক্ষ/g, "ksh");

  let out = "";
  for (const ch of pre) {
    out += BN_CHAR_MAP[ch] ?? ch;
  }

  return out
    .replace(/ph/g, "f")
    .replace(/v/g, "b")
    .replace(/q/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/z/g, "j")
    .replace(/w/g, "o")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function consonantSkeleton(s: string): string {
  const latin = toPhoneticLatin(s).replace(/\s+/g, "");
  return latin.replace(/[aeiouy]/g, "").replace(/(.)\1+/g, "$1");
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[b.length]!;
}

function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) {
    return Math.min(
      0.95,
      0.72 + (Math.min(a.length, b.length) / Math.max(a.length, b.length)) * 0.23,
    );
  }
  const dist = levenshtein(a, b);
  return Math.max(0, 1 - dist / Math.max(a.length, b.length));
}

export function findBestTaskMatch(
  query: string,
  tasks: AiTaskSummary[],
  preferDone: boolean,
): AiTaskSummary | null {
  if (tasks.length === 0) return null;

  const cleanedQuery = normalizeDigits(query)
    .replace(
      /(হয়ে\s*গেছে|হয়ে\s*গেছে|কমপ্লিট|সম্পন্ন|শেষ|করে\s*ফেলেছি|করে\s*ফেলছি|হয়নি|হয়নি|বাকি\s*আছে|ডিলিট|মুছে\s*দাও|বাদ\s*দাও|টিক\s*দাও|কাজটা|ওইটা|এইটা|mark\s*as\s*done|mark\s*done|complete[d]?|finished|done|undo|reopen|uncheck|delete|remove|task|the|this|that|please|করে\s*দাও|করো|দাও)/gi,
      " ",
    )
    .replace(/(গুলোর|গুলো|টাকে|টা|টি)(?=\s|$)/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const qRaw = cleanedQuery.toLowerCase();
  const qLat = toPhoneticLatin(cleanedQuery || query);
  const qSkel = consonantSkeleton(cleanedQuery || query);
  const qTokens = qLat.split(" ").filter((t) => t.length >= 2);

  let best: { task: AiTaskSummary; score: number } | null = null;

  for (const task of tasks) {
    const tRaw = normalizeDigits(task.title).toLowerCase().trim();
    const tLat = toPhoneticLatin(task.title);
    const tSkel = consonantSkeleton(task.title);
    const tTokens = tLat.split(" ").filter((t) => t.length >= 2);

    let score = Math.max(
      similarity(qRaw, tRaw),
      similarity(qLat, tLat),
      qSkel.length >= 3 && tSkel.length >= 3 ? similarity(qSkel, tSkel) * 0.96 : 0,
    );

    if (qTokens.length > 0 && tTokens.length > 0) {
      let tokenMatches = 0;
      for (const qt of qTokens) {
        let bestTok = 0;
        for (const tt of tTokens) {
          const s = Math.max(
            similarity(qt, tt),
            similarity(qt.replace(/[aeiouy]/g, ""), tt.replace(/[aeiouy]/g, "")) * 0.92,
          );
          if (s > bestTok) bestTok = s;
        }
        tokenMatches += bestTok;
      }
      const tokenScore = tokenMatches / Math.max(qTokens.length, tTokens.length);
      score = Math.max(score, tokenScore);
    }

    if (task.done === preferDone) score += 0.08;

    if (!best || score > best.score) {
      best = { task, score };
    }
  }

  return best && best.score >= 0.45 ? best.task : null;
}

function detectExplicitIntensity(text: string): Intensity | null {
  const lower = text.toLowerCase();
  if (/(epic|এপিক|ইপিক)/i.test(lower)) return 5;
  if (/(intense|ইনটেন্স|খুব\s*কঠিন|জরুরি|urgent|critical|অনেক\s*কঠিন)/i.test(lower)) return 4;
  if (/(hard|হার্ড|কঠিন|টাফ|tough)/i.test(lower)) return 3;
  if (/(normal|নরমাল|সাধারণ|মিডিয়াম|medium)/i.test(lower)) return 2;
  if (/(easy|ইজি|সহজ|হালকা|simple)/i.test(lower)) return 1;
  return null;
}

export function inferSmartIntensity(text: string): Intensity {
  const explicit = detectExplicitIntensity(text);
  if (explicit) return explicit;
  const lower = text.toLowerCase();
  if (
    /(exam|interview|deploy|release|surgery|pitch|thesis|ইন্টারভিউ|পরীক্ষা|ডেডলাইন|রিলিজ|প্রেজেন্টেশন)/i.test(
      lower,
    )
  ) {
    return 4;
  }
  if (
    /(meeting|মিটিং|gym|workout|study|assignment|project|coding|পড়া|অ্যাসাইনমেন্ট|রিপোর্ট|প্রজেক্ট|ব্যায়াম)/i.test(
      lower,
    )
  ) {
    return 3;
  }
  if (/(water|call|email|grocer|buy|bill|pay|পানি|কল|ইমেইল|বাজার|বিল|ফোন)/i.test(lower)) {
    return 1;
  }
  return 2;
}

const EN_MONTHS: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function parseDateAndTime(
  rawText: string,
  nowIso: string,
  timezoneOffsetMinutes: number,
): string | null {
  const text = normalizeDigits(rawText).toLowerCase();
  const baseUtcMs = Date.parse(nowIso) || Date.now();
  const localWall = new Date(baseUtcMs - timezoneOffsetMinutes * 60_000);

  let year = localWall.getUTCFullYear();
  let month = localWall.getUTCMonth();
  let day = localWall.getUTCDate();
  let hasDate = false;

  if (/(পরশু|day\s*after\s*tomorrow)/i.test(text)) {
    const d = new Date(Date.UTC(year, month, day + 2));
    year = d.getUTCFullYear();
    month = d.getUTCMonth();
    day = d.getUTCDate();
    hasDate = true;
  } else if (/(আগামীকাল|কালকে|কাল\b|tomorrow)/i.test(text)) {
    const d = new Date(Date.UTC(year, month, day + 1));
    year = d.getUTCFullYear();
    month = d.getUTCMonth();
    day = d.getUTCDate();
    hasDate = true;
  } else if (/(আজকে|আজ\b|today)/i.test(text)) {
    hasDate = true;
  }

  const isoMatch = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]) - 1;
    day = Number(isoMatch[3]);
    hasDate = true;
  } else {
    const dmyMatch = text.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/);
    if (dmyMatch) {
      day = Number(dmyMatch[1]);
      month = Number(dmyMatch[2]) - 1;
      if (dmyMatch[3]) {
        const y = Number(dmyMatch[3]);
        year = y < 100 ? 2000 + y : y;
      }
      hasDate = true;
    } else {
      const monthNameMatch = text.match(
        /\b(?:(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)|(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2}))\b/i,
      );
      if (monthNameMatch) {
        const dStr = monthNameMatch[1] ?? monthNameMatch[4];
        const mStr = (monthNameMatch[2] ?? monthNameMatch[3] ?? "").toLowerCase();
        if (dStr && mStr in EN_MONTHS) {
          day = Number(dStr);
          month = EN_MONTHS[mStr]!;
          hasDate = true;
        }
      } else {
        const tarikhMatch = text.match(/(?:আগামী\s*)?(\d{1,2})\s*(?:তারিখ|তারিখে)/);
        if (tarikhMatch) {
          const targetDay = Number(tarikhMatch[1]);
          if (targetDay >= 1 && targetDay <= 31) {
            if (targetDay < day && /আগামী/.test(text)) {
              const nextMonth = new Date(Date.UTC(year, month + 1, targetDay));
              year = nextMonth.getUTCFullYear();
              month = nextMonth.getUTCMonth();
              day = nextMonth.getUTCDate();
            } else {
              day = targetDay;
            }
            hasDate = true;
          }
        }
      }
    }
  }

  let hour: number | null = null;
  let minute = 0;

  const hasPmHint = /(pm|p\.m\.|দুপুর|বিকাল|বিকেল|সন্ধ্যা|রাত)/i.test(text);
  const hasAmHint = /(am|a\.m\.|সকাল|ভোর)/i.test(text);

  const timeColon = text.match(/\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/i);
  const timeBangla = text.match(/(\d{1,2})(?::(\d{2}))?\s*(?:টার\s*সময়|টার\s*সময়|টার|টায়|টায়|টা)/);
  const timeWord = text.match(/\b(\d{1,2})\s*(am|pm)\b/i);

  const m = timeColon ?? timeBangla ?? timeWord;
  if (m) {
    let h = Number(m[1]);
    const minVal = m[2] && /^\d+$/.test(m[2]) ? Number(m[2]) : 0;
    const suffix = (m[3] ?? (m[2] && /^(am|pm)$/i.test(m[2]) ? m[2] : "")).toLowerCase();
    if (h >= 0 && h <= 23 && minVal >= 0 && minVal <= 59) {
      if (suffix === "pm" && h < 12) h += 12;
      else if (suffix === "am" && h === 12) h = 0;
      else if (!suffix) {
        if (hasPmHint && h < 12 && !(/দুপুর/.test(text) && h === 12)) {
          if (/রাত/.test(text) && h === 12) h = 0;
          else if (!(/দুপুর/.test(text) && h >= 12)) h += 12;
        } else if (hasAmHint && h === 12) {
          h = 0;
        }
      }
      hour = h;
      minute = minVal;
    }
  }

  if (!hasDate && hour === null) return null;

  const finalHour = hour ?? 9;
  const finalMinute = minute;
  const utcMs =
    Date.UTC(year, month, day, finalHour, finalMinute, 0, 0) + timezoneOffsetMinutes * 60_000;
  return new Date(utcMs).toISOString();
}

function extractTimerMinutes(rawText: string): number | null {
  const text = normalizeDigits(rawText).toLowerCase();
  const m = text.match(
    /(\d{1,3})\s*(?:min(?:ute)?s?|মিনিট|মিঃ)\s*(?:timer|টাইমার|পর|পরে)?|(?:remind\s*(?:me)?\s*in|timer\s*(?:for)?)\s*(\d{1,3})\s*(?:min(?:ute)?s?|m)?/i,
  );
  const raw = m?.[1] ?? m?.[2];
  if (!raw) return null;
  const n = Number(raw);
  return n >= 1 && n <= 600 ? n : null;
}

function extractCleanTitle(rawText: string): string {
  const stripped = normalizeDigits(rawText)
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, " ")
    // Match Bangla time expressions (e.g. "12:00 টায়") BEFORE bare HH:mm so "টায়" is never stranded.
    .replace(/\d{1,2}(?::\d{2})?\s*(?:টার\s*সময়|টার\s*সময়|টার|টায়|টায়|টা)/g, " ")
    .replace(/\b\d{1,2}:\d{2}\s*(?:am|pm)?\b/gi, " ")
    .replace(/\b\d{1,2}\s*(?:am|pm)\b/gi, " ")
    .replace(/(?:আগামী\s*)?\d{1,2}\s*(?:তারিখ|তারিখে)/g, " ")
    .replace(/\d{1,3}\s*(?:min(?:ute)?s?|মিনিট)\s*(?:timer|টাইমার|পর|পরে)?/gi, " ")
    .replace(
      /(আজকে|আজ|আগামীকাল|কালকে|কাল|পরশু|সকাল|দুপুর|বিকাল|বিকেল|সন্ধ্যা|রাত|today|tomorrow|timer|remind me in)/gi,
      " ",
    )
    .replace(
      /(ইনটেনসিটি|intensity|easy|normal|hard|intense|epic|ইজি|সহজ|নরমাল|সাধারণ|হার্ড|কঠিন|ইনটেন্স|জরুরি|এপিক)/gi,
      " ",
    )
    .replace(
      /(অ্যাসাইন\s*করে\s*দাও|অ্যাসাইন\s*করো|অ্যাসাইন|এসাইন|assign\s*kore\s*dao|assign|add\s*task|create\s*task|করে\s*দাও|সেট\s*করো|দিয়ে\s*রাখলাম|দিয়ে\s*দাও|আছে|একটা|একটি|টাইম|সময়|সময়|এই\s*কয়টায়|কয়টায়|বলে\s*দিলাম|ওখানে)/gi,
      " ",
    )
    .replace(/[,।!?;:|—–]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (stripped.length >= 2) return stripped.slice(0, 120);
  const fallback = rawText.trim().slice(0, 120);
  return fallback || "New task";
}

export function parseCommandLocally(req: AiAssistantRequest): AiAssistantResponse {
  const raw = req.message.trim();
  const normalized = normalizeDigits(raw).toLowerCase();

  const wantsAssign =
    /(অ্যাসাইন|এসাইন|assign|add\s*task|create|সেট\s*কর|করে\s*দাও|দিয়ে\s*দাও|অ্যাড\s*কর)/i.test(raw);
  const isDelete = /(ডিলিট|মুছে|বাদ\s*দাও|delete|remove)/i.test(normalized);
  const isUncomplete = /(হয়নি|হয়নি|বাকি\s*আছে|undo|reopen|uncheck|not\s*done)/i.test(normalized);
  const isComplete =
    !isUncomplete &&
    /(হয়ে\s*গেছে|হয়ে\s*গেছে|হইছে|কমপ্লিট|সম্পন্ন|শেষ\s*হয়েছে|শেষ|করে\s*ফেলেছি|করে\s*ফেলছি|টিক\s*দাও|mark\s*(?:as\s*)?done|complete[d]?|finished|\bdone\b)/i.test(
      normalized,
    );

  if (isDelete) {
    const matched = findBestTaskMatch(raw, req.tasks, false);
    if (matched) {
      return {
        reply: `"${matched.title}" টাস্কটি ডিলিট করার জন্য প্রস্তুত।`,
        autoApply: false,
        provider: "local",
        actions: [{ type: "delete_task", taskId: matched.id, title: matched.title }],
      };
    }
  }

  if (isUncomplete) {
    const matched = findBestTaskMatch(raw, req.tasks, true);
    if (matched) {
      return {
        reply: `"${matched.title}" টাস্কটি আবার অ্যাক্টিভ কিউতে ফিরিয়ে নেওয়া হয়েছে।`,
        autoApply: true,
        provider: "local",
        actions: [{ type: "uncomplete_task", taskId: matched.id, title: matched.title }],
      };
    }
  }

  if (isComplete) {
    const matched = findBestTaskMatch(raw, req.tasks, false);
    if (matched) {
      return {
        reply: `দারুণ! "${matched.title}" কমপ্লিট হিসেবে টিকমার্ক করে XP যোগ করা হয়েছে।`,
        autoApply: true,
        provider: "local",
        actions: [{ type: "complete_task", taskId: matched.id, title: matched.title }],
      };
    }
    return {
      reply: "কোন টাস্কটি শেষ হয়েছে তা স্পষ্টভাবে মেলানো যায়নি — অনুগ্রহ করে নামের অংশ লিখুন।",
      autoApply: false,
      provider: "local",
      actions: [],
    };
  }

  const timerMinutes = extractTimerMinutes(raw);
  const scheduledAt = parseDateAndTime(raw, req.nowIso, req.timezoneOffsetMinutes);

  if (timerMinutes && !scheduledAt && !wantsAssign) {
    const matched = findBestTaskMatch(
      raw,
      req.tasks.filter((t) => !t.done),
      false,
    );
    if (matched) {
      return {
        reply: `"${matched.title}" টাস্কের জন্য ${timerMinutes} মিনিটের টাইমার চালু করা হয়েছে।`,
        autoApply: true,
        provider: "local",
        actions: [{ type: "start_timer", taskId: matched.id, title: matched.title, timerMinutes }],
      };
    }
  }

  const intensity = inferSmartIntensity(raw);
  const title = extractCleanTitle(raw);
  const intensityLabel = INTENSITY_LEVELS.find((l) => l.level === intensity)?.label ?? "Normal";

  const action: AiAction = {
    type: "create_task",
    title,
    scheduledAt,
    intensity,
    timerMinutes,
  };

  return {
    reply: wantsAssign
      ? `"${title}" (${intensityLabel}) টাস্কটি আপনার তালিকায় অ্যাসাইন করা হয়েছে।`
      : `"${title}" (${intensityLabel}) প্রিভিউ তৈরি হয়েছে — অ্যাসাইন করতে Confirm বা "অ্যাসাইন" বলুন।`,
    autoApply: wantsAssign,
    provider: "local",
    actions: [action],
  };
}
