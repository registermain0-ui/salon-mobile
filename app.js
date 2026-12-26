/* =====================================================================
 * サロン受付 モバイル版 M-V1
 * PC版 Este V3.7 (MensEstheSuite.Plugin.Timetable) のロジックを移植
 * 時刻は「営業日タイムラインの分」(420=7:00 〜 1859=30:59)で扱う
 * ===================================================================== */
"use strict";

/* ================= 定数(PC版準拠) ================= */
const BIZ_START_MIN = 7 * 60;         // 7:00
const BIZ_END_MIN   = 30 * 60 + 59;   // 30:59
const CUTOFF_HOUR   = 6;              // 営業日切替(翌6:00まで前営業日)
const MINUTE_STEP   = 10;             // 10分グリッド
const COLUMNS       = (24 * 60) / MINUTE_STEP; // 144
const COURSES       = [60, 80, 100, 120];
const SEARCH_COURSES = [60, 80, 100, 120, 140, 160, 180]; // 空枠検索用

const APP_VERSION = "V-28.9";

/* ================= 純粋ロジック(移植) ================= */

// TimeSpan文字列/入力 → 営業分。 "26:30"/"2630"/"930" 対応。不正はnull
function parseBizTime(raw) {
  if (raw == null) return null;
  let s = String(raw).trim().replace(/：/g, ":").replace(/[^\d:]/g, "");
  if (!s) return null;
  let h, m;
  if (s.includes(":")) {
    const p = s.split(":");
    if (p.length !== 2 || p[0] === "" || p[1] === "") return null;
    h = parseInt(p[0], 10); m = parseInt(p[1], 10);
  } else if (s.length === 3) {
    h = parseInt(s.slice(0, 1), 10); m = parseInt(s.slice(1), 10);
  } else if (s.length === 4) {
    h = parseInt(s.slice(0, 2), 10); m = parseInt(s.slice(2), 10);
  } else return null;
  if (isNaN(h) || isNaN(m) || m < 0 || m > 59) return null;
  if (h >= 0 && h < 7) h += 24;              // 0:00〜6:59 → 24〜30時扱い
  if (h < 7 || h > 30) return null;
  let v = h * 60 + m;
  if (v > BIZ_END_MIN) v = BIZ_END_MIN;
  return v;
}

// 営業分 → "26:30" 形式
function fmtBiz(min) {
  if (min == null) return "";
  const h = Math.floor(min / 60), m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

// SNS用: 通常24h表記(0〜9時は0埋めしない。M-V13.5: 「8:20」「0:15」のように直接時間で表示)
function fmtNormal(min) {
  const h = Math.floor(min / 60) % 24, m = min % 60;
  return `${h}:${String(m).padStart(2, "0")}`;
}

// ★V-27.7: 最短取得コピーのスペースは全角のみ(責任者指示)。文字(数字・コロン等)は従来通り半角のまま
function toFullWidthSpaces(s) {
  return String(s ?? "").replace(/[ \t]/g, "　");
}
// 名前の埋めも全角スペースだけを使う(半角スペースは混ぜない)。
// 半角1文字分だけ余る場合は全角スペース1つに繰り上げるため、その行だけ半角1文字分広くなる
function textWidthUnits(s) {
  let len = 0;
  for (const ch of String(s ?? "")) len += (ch.codePointAt(0) > 0xFF) ? 2 : 1;
  return len;
}
function padNameFullWidthSpaces(s, width) {
  const pad = Math.max(0, width * 2 - textWidthUnits(s));
  return s + "　".repeat(Math.ceil(pad / 2));
}
// ★V-27.8: その日コピーに出る一番長い名前に合わせて全行の時刻位置を揃える
// ★V-27.10: 最低5文字分の固定幅をやめ、最長名＋全角スペース1つで揃える
function snsNameWidth(names) {
  return names.length ? Math.max(...names.map(n => Math.ceil(textWidthUnits(n) / 2))) : 0;
}
// ★V-28: 翌日準備の対象日(営業日の翌日)
function nextDateKey(key) {
  const d = dateKeyToDate(key);
  d.setDate(d.getDate() + 1);
  return toDateKey(d);
}
function nextDayTargetKey(now) { return nextDateKey(getBusinessDate(now)); }
// ★V-28: HP表記("HH:MM" / 終了"ラスト")→営業分。
// 出勤開始は一番早くて7:00。開始が0:00〜6:59なら深夜帯として開始・終了とも+24h
// (例: 0:00〜ラスト → 24:00〜29:00。"ラスト"=29:00は既に+24h表記なので足さない)。
// 開始7:00以降は従来通り、終了が開始以下なら終了+24h(深夜終了の翌なし表記)。不正はnull
function parseShiftTimeRange(start, end) {
  const parse = v => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? "").trim());
    if (!m) return null;
    const h = Number(m[1]), mm = Number(m[2]);
    if (h > 29 || mm > 59) return null;
    return h * 60 + mm;
  };
  let s = parse(start);
  if (s == null) return null;
  let e = String(end ?? "").trim() === "ラスト" ? 29 * 60 : parse(end);
  if (e == null) return null;
  if (s < 7 * 60) {
    s += 24 * 60;
    if (e < 24 * 60) e += 24 * 60;
    if (e <= s) return null;
  } else if (e <= s) {
    e += 24 * 60;
  }
  return { startMin: s, endMin: e };
}
// ★V-28: シフト受け口のitemsをセラピスト登録名と完全一致で照合する。
// 未登録名・時刻不正・同一セラピスト重複は取り込まず一覧で返す
function matchShiftItems(items, therapists) {
  const byName = new Map((therapists || []).map(t => [t.name, t]));
  const matched = [], unmatched = [], invalid = [];
  const seen = new Set();
  for (const it of (Array.isArray(items) ? items : [])) {
    const name = String((it && it.name) ?? "").trim();
    const t = byName.get(name);
    if (!t) { if (name && !unmatched.includes(name)) unmatched.push(name); continue; }
    const range = parseShiftTimeRange(it.start, it.end);
    if (!range) { invalid.push(name); continue; }
    if (seen.has(t.id)) { invalid.push(name); continue; }
    seen.add(t.id);
    // HP表記→システム表記(船橋→船、津田沼→津)
    const areaMap = { "船橋": "船", "津田沼": "津" };
    const rawArea = String(it.area ?? "").trim();
    matched.push({ therapistId: t.id, name, area: areaMap[rawArea] || rawArea,
      startMin: range.startMin, endMin: range.endMin });
  }
  return { matched, unmatched, invalid };
}
// ★V-28: 空き枠総検索の空き計算。インターバルを差し引いた空き時間帯のうち
// 60分以上(60分コースが入る)ものだけ返す。last=trueは退勤までの最後の枠
function computeFreeSlots(att, reservations, interval) {
  const iv = Number.isFinite(interval) && interval > 0 ? interval : 0;
  const shiftStart = att.startMin, shiftEnd = att.endMin;
  const res = (reservations || [])
    .filter(r => r && r.start != null && r.end != null && r.end > shiftStart && r.start < shiftEnd)
    .slice().sort((a, b) => a.start - b.start);
  const slots = [];
  let cursor = shiftStart; // 次の空きの開始候補(直前予約の終了+インターバル)
  for (const r of res) {
    const gapEnd = Math.min(r.start - iv, shiftEnd);
    if (gapEnd - cursor >= 60) slots.push({ s: cursor, e: gapEnd, last: false });
    cursor = Math.max(cursor, r.end + iv);
  }
  if (shiftEnd - cursor >= 60) slots.push({ s: cursor, e: shiftEnd, last: true });
  return slots;
}
// ★V-28: 空き枠の表示。退勤までの最後の枠は残りが閾値以上なら開始時刻のみ
function formatFreeSlot(slot, thresholdMin) {
  if (slot.last && slot.e - slot.s >= thresholdMin) return `${fmtNormal(slot.s)}〜`;
  return `${fmtNormal(slot.s)}〜${fmtNormal(slot.e)}`;
}
// ★V-28: 空き枠総検索のコピー用テキスト。スペースは全角のみ、名前欄は最長名に揃える
// ★V-28.6: 名前はフルネームでなく「苗字＋さん」(通常モードと同じsanName。例: 音羽さん　11:00〜)
// ★V-28.9: 名前と時間の間の全角空白数は通常モードと同じ調整値(gap、0〜5)を使う
function buildFreeSlotsText(dateKey, rows, thresholdMin, gap) {
  const g = Number.isFinite(gap) ? Math.min(5, Math.max(0, Math.trunc(gap))) : 1;
  const d = dateKeyToDate(dateKey);
  const head = `${d.getMonth() + 1}/${d.getDate()}(${"日月火水木金土"[d.getDay()]})　空き枠`;
  const names = rows.map(r => sanName(r.name));
  const width = snsNameWidth(names);
  const lines = rows.map((r, i) => {
    const slots = r.slots.map(sl => formatFreeSlot(sl, thresholdMin)).join("／");
    return toFullWidthSpaces(`${padNameFullWidthSpaces(names[i], width)}${"　".repeat(g)}${slots}`);
  });
  return [head, ...lines].join("\n");
}
// ★V-28.6: 総当モードの並び。エリアで分けず、最初の空き枠開始が早い順(通常モードの最短順と同じ考え方)
function sortSouatariRows(rows) {
  return (rows || []).slice().sort((x, y) =>
    ((x.slots && x.slots[0] ? x.slots[0].s : 1e9) - (y.slots && y.slots[0] ? y.slots[0].s : 1e9))
    || String(x.name || "").localeCompare(String(y.name || ""), "ja"));
}
// ★V-28.6: シフト自動反映の判定。対象日の取得分で、前回反映したfetchedAtより新しい時だけ反映する。
// fetchedAtが無い取得分は重複判定ができないため自動反映しない(手動読み込みは可能)
function shouldAutoApplyShift(data, targetDate, applied) {
  if (!data || data.date !== targetDate) return false;
  if (!Array.isArray(data.items) || data.items.length === 0) return false;
  if (!data.fetchedAt) return false;
  if (!applied || !applied.fetchedAt) return true;
  const cur = Date.parse(data.fetchedAt), prev = Date.parse(applied.fetchedAt);
  if (Number.isFinite(cur) && Number.isFinite(prev)) return cur > prev;
  return String(data.fetchedAt) > String(applied.fetchedAt);
}
// ★V-27.9: セラピストIDの採番。端末ごとの連番(seq)だけだと、他端末で登録された
// セラピストを受信してもseqが進まず、次にこの端末で新規登録した時に同じIDを
// 再発行してFirestore上の既存セラピストを上書きしてしまう(新規が消える原因)。
// 既存IDの最大値も見て、その次を発行する。
function computeNextTherapistId(seq, therapists) {
  const maxExisting = (therapists || []).reduce((m, t) => Math.max(m, Number(t && t.id) || 0), 0);
  return Math.max(Number(seq) || 0, maxExisting) + 1;
}
// ★V-27.11: 指名料の選択肢(設定で編集可能)。0以上の整数のみ・重複除去・入力順を維持
function normalizeNominationFees(list) {
  const out = [];
  for (const v of (Array.isArray(list) ? list : [])) {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) continue;
    if (!out.includes(n)) out.push(n);
  }
  return out.length ? out : [1000, 2000];
}

// 営業日判定: 現在時刻→営業日("YYYY-MM-DD")
function getBusinessDate(now) {
  const d = new Date(now);
  if (d.getHours() < CUTOFF_HOUR) d.setDate(d.getDate() - 1);
  return toDateKey(d);
}
function toDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function dateKeyToDate(key) {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
}

// 「今」を選択営業日のタイムライン分へ写像(10分切下げ)。PC: MapNowToBusinessTimeline
function mapNowToBizMin(now) {
  const d = new Date(now);
  const mm10 = Math.floor(d.getMinutes() / 10) * 10;
  let h = d.getHours();
  if (h < CUTOFF_HOUR) h += 24;
  return h * 60 + mm10;
}

// ★V-25: 現在時刻を営業分で返す(分単位・丸めなし)。0:00〜5:59は+24時間(24〜29時台)
function nowBizMinExact(now) {
  const d = new Date(now);
  let h = d.getHours();
  if (h < CUTOFF_HOUR) h += 24;
  return h * 60 + d.getMinutes();
}

// ★V-24/V-25: 予約の開始時刻が「現在時刻(分単位)+準備時間」より前か判定(今日の営業日の予約のみ対象)
// 例: 現在17:28・準備15分 → 17:43より前の開始時刻は警告
// 戻り: {tooSoon:boolean, limitMin:number|null}(limitMin=現在時刻+準備時間)
function checkStartTooSoon(dateKey, startMin, now, prep) {
  if (dateKey !== getBusinessDate(now)) return { tooSoon: false, limitMin: null };
  const limitMin = nowBizMinExact(now) + (Number.isFinite(prep) ? prep : 0);
  return { tooSoon: startMin < limitMin, limitMin };
}

// 選択日の初期基準時刻(分)。PC: ComputeDefaultBaseTimeForSelectedDate + RoundDownTo5
function defaultBaseMin(selectedDateKey, now, roundTo = 5) {
  const r = Math.max(1, roundTo);
  if (selectedDateKey === getBusinessDate(now)) {
    const v = mapNowToBizMin(now);
    return Math.floor(v / r) * r;
  }
  return BIZ_START_MIN;
}

function parseIntervalMinutes(s, def = 20) {
  const m = parseInt(s, 10);
  return (!isNaN(m) && m > 0) ? m : def;
}

// 出勤の start/end 補正。end<=start は +24h(PC: TryFindEarliestSlot冒頭)
function normAttendance(a) {
  let s = a.startMin != null ? a.startMin : BIZ_START_MIN;
  let e = a.endMin   != null ? a.endMin   : 30 * 60;
  if (e <= s) e += 24 * 60;
  return { s, e };
}

// 旧データ補正: 7:00未満は+24h(PC: NormalizeSpanToBusinessTimeline)
function normSpan(min) { return min < BIZ_START_MIN ? min + 24 * 60 : min; }

/* 最短取得(PC: TimetableView.TryFindEarliestSlot 完全移植)
 * blocks: [{s,e}](予約+仮押さえ, 営業分), a:{startMin,endMin}, nowMin:基準(営業分), interval:分
 * 戻り: {found, startMin, maxCourse} */
function tryFindEarliestSlot(a, blocksIn, nowMin, interval, prep = 15) {
  const { s: bizStart, e: bizEnd } = normAttendance(a);

  const blocks = blocksIn
    .map(b => {
      let s = normSpan(b.s), e = normSpan(b.e);
      if (e <= s) e += 24 * 60;
      return { s, e, hold: !!b.hold };
    })
    .sort((x, y) => x.s - y.s);

  // 状態別基準(V3.9: 仮押さえはインターバル無しで押し上げ)
  let stateStart;
  const inService = blocks.find(b => b.s <= nowMin && nowMin < b.e);
  if (nowMin < bizStart) {
    const p = nowMin + prep;
    stateStart = p > bizStart ? p : bizStart;
  } else if (inService) {
    stateStart = inService.e + (inService.hold ? 0 : interval);
  } else {
    stateStart = nowMin + prep;
    for (const b of blocks) {
      const guardEnd = b.e + (b.hold ? 0 : interval);
      if (stateStart >= b.s && stateStart < guardEnd) stateStart = guardEnd;
    }
  }

  // ギャップ探索(予約はインターバル控除、仮押さえは控除なし)
  let prevEnd = bizStart, prevHold = false, hasPrev = false;
  for (const b of blocks) {
    const gapStart = hasPrev ? prevEnd + (prevHold ? 0 : interval) : bizStart;
    const gapEnd = b.s - (b.hold ? 0 : interval);
    const start = Math.max(gapStart, stateStart);
    if (start < gapEnd) {
      const free = Math.floor(gapEnd - start);
      if (free >= 60) {
        const max = free >= 120 ? 120 : free >= 100 ? 100 : free >= 80 ? 80 : 60;
        return { found: true, startMin: start, maxCourse: max };
      }
    }
    prevEnd = b.e; prevHold = b.hold; hasPrev = true;
  }
  let finalStart = hasPrev ? prevEnd + (prevHold ? 0 : interval) : bizStart;
  finalStart = Math.max(finalStart, stateStart);
  if (finalStart < bizEnd) {
    const free = Math.floor(bizEnd - finalStart);
    if (free >= 60) {
      const max = free >= 120 ? 120 : free >= 100 ? 100 : free >= 80 ? 80 : 60;
      return { found: true, startMin: finalStart, maxCourse: max };
    }
  }
  return { found: false, startMin: null, maxCourse: 0 };
}

/* 空枠検索: 指定コースが入る最初の空きを探す(状態基準は tryFindEarliestSlot と同一)
 * V3.9: 仮押さえ(hold=true)はインターバル無し。maxCourse は検索コースそのものを返す。
 * ladder引数は表示用(maxTextEx)に残すが、maxCourse算出には使わない。
 * 戻り: {found, startMin, maxCourse(=courseMin)} */
function findSlotForCourse(a, blocksIn, nowMin, interval, courseMin, ladder, prep = 15) {
  const { s: bizStart, e: bizEnd } = normAttendance(a);
  const blocks = blocksIn
    .map(b => {
      let s = normSpan(b.s), e = normSpan(b.e);
      if (e <= s) e += 24 * 60;
      return { s, e, hold: !!b.hold };
    })
    .sort((x, y) => x.s - y.s);

  let stateStart;
  const inService = blocks.find(b => b.s <= nowMin && nowMin < b.e);
  if (nowMin < bizStart) {
    const p = nowMin + prep;
    stateStart = p > bizStart ? p : bizStart;
  } else if (inService) {
    stateStart = inService.e + (inService.hold ? 0 : interval);
  } else {
    stateStart = nowMin + prep;
    for (const b of blocks) {
      const guardEnd = b.e + (b.hold ? 0 : interval);
      if (stateStart >= b.s && stateStart < guardEnd) stateStart = guardEnd;
    }
  }

  let prevEnd = bizStart, prevHold = false, hasPrev = false;
  for (const b of blocks) {
    const gapStart = hasPrev ? prevEnd + (prevHold ? 0 : interval) : bizStart;
    const gapEnd = b.s - (b.hold ? 0 : interval);
    const start = Math.max(gapStart, stateStart);
    if (start < gapEnd) {
      const free = Math.floor(gapEnd - start);
      if (free >= courseMin) {
        return { found: true, startMin: start, maxCourse: courseMin };
      }
    }
    prevEnd = b.e; prevHold = b.hold; hasPrev = true;
  }
  let finalStart = hasPrev ? prevEnd + (prevHold ? 0 : interval) : bizStart;
  finalStart = Math.max(finalStart, stateStart);
  if (finalStart < bizEnd) {
    const free = Math.floor(bizEnd - finalStart);
    if (free >= courseMin) {
      return { found: true, startMin: finalStart, maxCourse: courseMin };
    }
  }
  return { found: false, startMin: null, maxCourse: 0 };
}

/* ラスト枠検索: 指定コースが取れる「一番遅い開始時刻」を探す
 * 下限は最短検索と同じ状態基準(準備時間・施術中・インターバル)を適用
 * V3.9: 仮押さえ(hold=true)はインターバル無し。maxCourse は検索コースそのものを返す。
 * 戻り: {found, startMin(最遅開始), maxCourse(=courseMin)} */
function findLastSlotForCourse(a, blocksIn, nowMin, interval, courseMin, ladder, prep = 15) {
  const { s: bizStart, e: bizEnd } = normAttendance(a);
  const blocks = blocksIn
    .map(b => {
      let s = normSpan(b.s), e = normSpan(b.e);
      if (e <= s) e += 24 * 60;
      return { s, e, hold: !!b.hold };
    })
    .sort((x, y) => x.s - y.s);

  let stateStart;
  const inService = blocks.find(b => b.s <= nowMin && nowMin < b.e);
  if (nowMin < bizStart) {
    const p = nowMin + prep;
    stateStart = p > bizStart ? p : bizStart;
  } else if (inService) {
    stateStart = inService.e + (inService.hold ? 0 : interval);
  } else {
    stateStart = nowMin + prep;
    for (const b of blocks) {
      const guardEnd = b.e + (b.hold ? 0 : interval);
      if (stateStart >= b.s && stateStart < guardEnd) stateStart = guardEnd;
    }
  }

  let best = null; // {startMin}
  const consider = (gapStart, gapEnd) => {
    const start = Math.max(gapStart, stateStart);
    if (start >= gapEnd) return;
    const free = Math.floor(gapEnd - start);
    if (free < courseMin) return;
    const lastStart = gapEnd - courseMin; // このギャップでの最遅開始
    if (!best || lastStart > best.startMin) {
      best = { startMin: lastStart, maxCourse: courseMin };
    }
  };

  let prevEnd = bizStart, prevHold = false, hasPrev = false;
  for (const b of blocks) {
    const gapStart = hasPrev ? prevEnd + (prevHold ? 0 : interval) : bizStart;
    const gapEnd = b.s - (b.hold ? 0 : interval);
    consider(gapStart, gapEnd);
    prevEnd = b.e; prevHold = b.hold; hasPrev = true;
  }
  const finalStart = hasPrev ? prevEnd + (prevHold ? 0 : interval) : bizStart;
  consider(finalStart, bizEnd);

  return best ? { found: true, ...best } : { found: false, startMin: null, maxCourse: 0 };
}
// 最大コース表記(拡張版): ladder指定可。括弧内=上限内、括弧外=空きはあるが上限超過
function maxTextEx(gapMax, cap, ladder) {
  const hi = Math.min(gapMax, cap);
  const inP = ladder.filter(c => c <= hi).join("/");
  const outP = ladder.filter(c => c > cap && c <= gapMax).join("/");
  let s = `(${inP})`;
  if (outP) s += " " + outP;
  return s;
}

// 最大コース表記。括弧内=上限内、括弧外=空きはあるが上限超過(PC: ShortestPane.MaxText)
function maxText(gapMax, cap) {
  const hi = Math.min(gapMax, cap);
  const inP = COURSES.filter(c => c <= hi).join("/");
  const outP = COURSES.filter(c => c > cap && c <= gapMax).join("/");
  let s = `(${inP})`;
  if (outP) s += " " + outP;
  return s;
}

// 姓抽出(PC: ShortestPane.SanName 移植)
function isKanjiChar(ch) {
  const c = ch.codePointAt(0);
  return (c >= 0x4E00 && c <= 0x9FFF) || c === 0x3005 || c === 0x303B;
}
function isHiragana(ch) {
  const c = ch.codePointAt(0);
  return c >= 0x3041 && c <= 0x3096;
}
function sanName(name) {
  if (!name || !name.trim()) return "さん";
  const s = name.trim();
  if (!isKanjiChar(s[0])) {
    // 先頭が漢字でない場合: ひらがな直前まで
    let cut = s.length;
    for (let i = 0; i < s.length; i++) { if (isHiragana(s[i])) { cut = i; break; } }
    const head = s.slice(0, cut) || s;
    return head + "さん";
  }
  // 先頭が漢字: 最後に漢字で終わる位置まで(途中の記号・カタカナ許容)
  let lastKanji = 0;
  for (let i = 0; i < s.length; i++) {
    if (isHiragana(s[i])) break;
    if (isKanjiChar(s[i])) lastKanji = i;
  }
  return s.slice(0, lastKanji + 1) + "さん";
}
// ★V-27.18: 苗字だけ(sanNameから「さん」を除く)
function therapistSurname(name) {
  if (!name || !name.trim()) return "";
  return sanName(name).replace(/さん$/, "");
}
// 全角スペース詰め(PC: PadName)
function padName(s, width) {
  let len = 0;
  for (const ch of s) len += (ch.codePointAt(0) > 0xFF) ? 2 : 1;
  const pad = Math.max(0, width * 2 - len);
  return s + "　".repeat(Math.floor(pad / 2)) + (pad % 2 ? " " : "");
}

// 終了時刻計算(PC: ReservationDialog.CalcEnd)
function calcEnd(startMin, course, ext) {
  let e = startMin + course + Math.max(0, ext || 0);
  if (e > BIZ_END_MIN) e = BIZ_END_MIN;
  return e;
}

// 総額計算(PC: RecalcTotal 拡張。OP金額・指名料適用は設定から解決して渡す)
function calcTotal(prices, course, ext, discount, opPrice, applyNomFee, nominationFee) {
  const base = prices.coursePrice[course];
  if (base == null) return null;
  const unit = Math.max(1, prices.extensionUnitMinutes);
  const extPrice = Math.floor(Math.max(0, ext || 0) / unit) * Math.max(0, prices.extensionUnitPrice);
  const op = Math.max(0, opPrice || 0);
  const nomFee = applyNomFee ? Math.max(0, nominationFee || 0) : 0;
  let total = base + extPrice + op + nomFee - Math.max(0, discount || 0);
  return total < 0 ? 0 : total;
}

/* ★M-V12: セラピスト送信文生成(PC: SendMessageBuilder と同一仕様・同一出力)
   変数: {開始}{終了}{分}{コース}{延長}{属性}{顧客名}{下四桁}{金額}{割引}{指名文言}{指名}{セラピスト}{OP}{メモ}
   ・{金額} = (コース料金+延長料金+指名料) − 割引 (0未満は0・OPは含めない)
   ・行内の既知変数がすべて空(数値0含む)ならその行を丸ごと省略
   ・空値の変数は直後の空白(半角/全角)1文字も除去 / 連続空行は1行に / 先頭末尾の空行は除去 */
function fmtMsgTime(min) { // ★M-V13.5: 出力統一のため24時以降は巻き戻す表記(最短取得コピーと同じfmtNormal仕様)
  if (min == null || min < 0) return "";
  return fmtNormal(min);
}
function resolveAttrDisplay(rules, attr, nom) {
  for (const rule of (rules || [])) {
    if (!rule) continue;
    const attrOk = !rule.input || rule.input === attr;
    const nomOk = !rule.nom || rule.nom === nom;
    if (attrOk && nomOk) return rule.output || "";
  }
  return attr;
}
function renderSendTemplate(template, vars) {
  const lines = String(template || "").replace(/\r\n/g, "\n").split("\n");
  const out = [];
  for (const line of lines) {
    // 1周目: 既知変数の有無と空判定
    let hasVar = false, allEmpty = true;
    let i = 0;
    while (i < line.length) {
      const open = line.indexOf("{", i);
      if (open < 0) break;
      const close = line.indexOf("}", open + 1);
      if (close < 0) break;
      const name = line.slice(open + 1, close);
      if (Object.prototype.hasOwnProperty.call(vars, name)) {
        hasVar = true;
        if (vars[name] !== "") allEmpty = false;
      }
      i = close + 1;
    }
    if (hasVar && allEmpty) continue; // 変数がすべて空 → 行ごと省略
    // 2周目: 置換(空値は直後の空白1文字も除去)
    let sb = "";
    i = 0;
    while (i < line.length) {
      const open = line.indexOf("{", i);
      if (open < 0) { sb += line.slice(i); break; }
      const close = line.indexOf("}", open + 1);
      if (close < 0) { sb += line.slice(i); break; }
      sb += line.slice(i, open);
      const name = line.slice(open + 1, close);
      if (Object.prototype.hasOwnProperty.call(vars, name)) {
        sb += vars[name];
        i = close + 1;
        if (vars[name] === "" && i < line.length && (line[i] === " " || line[i] === "　")) i++;
      } else {
        sb += line.slice(open, close + 1); // 未知の変数は文字通り残す
        i = close + 1;
      }
    }
    out.push(sb);
  }
  // 連続する空行を1行にまとめ、先頭・末尾の空行は除去
  const collapsed = [];
  for (const l of out) {
    if (l === "" && collapsed.length > 0 && collapsed[collapsed.length - 1] === "") continue;
    collapsed.push(l);
  }
  while (collapsed.length > 0 && collapsed[0] === "") collapsed.shift();
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") collapsed.pop();
  return collapsed.join("\n");
}
function buildTherapistMessage(inp, prices, fmt, template) {
  const base = prices.coursePrice[inp.courseMinutes] ?? 0;
  const unit = Math.max(1, prices.extensionUnitMinutes);
  const extPrice = Math.floor(Math.max(0, inp.extensionMinutes || 0) / unit) * Math.max(0, prices.extensionUnitPrice);
  const discount = Math.max(0, inp.discountAmount || 0);
  let amount = base + extPrice + Math.max(0, inp.nominationFeeApplied || 0) - discount;
  if (amount < 0) amount = 0;
  const totalMinutes = Math.max(0, inp.courseMinutes || 0) + Math.max(0, inp.extensionMinutes || 0);
  const nomCopy = (inp.nominationCopyName != null ? inp.nominationCopyName : (inp.nominationType || "")); // ★V-28.9: 判定はコピー表示
  const nomPhrase = (fmt.nomPhrases || []).find(m => m.input === nomCopy);
  const dateObj = inp.dateKey ? dateKeyToDate(inp.dateKey) : null;
  const vars = {
    // ★V-27.15: 事前予約メモ用({日付}=M/D、{曜日}=1文字)
    "日付": dateObj ? `${dateObj.getMonth() + 1}/${dateObj.getDate()}` : "",
    "曜日": dateObj ? "日月火水木金土"[dateObj.getDay()] : "",
    "開始": fmtMsgTime(inp.start),
    "終了": fmtMsgTime(inp.end),
    "分": totalMinutes > 0 ? String(totalMinutes) : "",
    "コース": inp.courseMinutes > 0 ? String(inp.courseMinutes) : "",
    "延長": inp.extensionMinutes > 0 ? String(inp.extensionMinutes) : "",
    "属性": resolveAttrDisplay(fmt.attrMap, inp.customerAttr || "", nomCopy),
    "顧客名": inp.customer || "",
    "下四桁": inp.phoneLast4 || "",
    "金額": amount > 0 ? String(amount) : "",
    "割引": discount > 0 ? String(discount) : "",
    "指名文言": nomPhrase ? (nomPhrase.output || "") : "",
    "指名": nomCopy,
    "セラピスト": inp.therapistName || "",
    "セラピスト名": therapistSurname(inp.therapistName || ""),
    "苗字": therapistSurname(inp.therapistName || ""),
    "OP": inp.opFlag || "",
    "メモ": inp.memo || ""
  };
  return renderSendTemplate(template || fmt.therapistTemplate, vars);
}
// ★V-27.15: 事前予約のメモ貼り付け用(メモ用テンプレートで生成)
function buildMemoMessage(inp, prices, fmt) {
  return buildTherapistMessage(inp, prices, fmt, fmt.memoTemplate || fmt.therapistTemplate);
}
// ★V-27.16: 事前予約のセラピスト向けは、通常テンプレートの頭に日付(曜日)を付けるだけ(専用テンプレートなし)
function buildAdvanceTherapistMessage(inp, prices, fmt) {
  return buildTherapistMessage(inp, prices, fmt, `{日付}({曜日})\n${fmt.therapistTemplate}`);
}
// ★V-27.12: 顧客用コピー(外部テンプレートへ手貼りする差し込み部分のみ・固定形式)
//   開始時刻～合計分 / セラピスト名(苗字)さん / ※割引額円割引適用(割引がある時だけ)
function buildCustomerCopy(inp) {
  const totalMinutes = Math.max(0, inp.courseMinutes || 0) + Math.max(0, inp.extensionMinutes || 0);
  const lines = [`${fmtMsgTime(inp.start)}～${totalMinutes}分`, sanName(inp.therapistName || "")];
  const discount = Math.max(0, inp.discountAmount || 0);
  if (discount > 0) lines.push(`※${discount}円割引適用`);
  return lines.join("\n");
}

// 重複検出(PC: FindOverlaps)
function findOverlaps(reservations, r, editId) {
  const s = normSpan(r.start), e0 = normSpan(r.end);
  const e = e0 <= s ? e0 + 24 * 60 : e0;
  return reservations.filter(x => {
    if (x.therapistId !== r.therapistId) return false;
    if (editId && x.id === editId) return false;
    let xs = normSpan(x.start), xe = normSpan(x.end);
    if (xe <= xs) xe += 24 * 60;
    return s < xe && e > xs;
  });
}

// 退勤超過(PC: IsOverEndOfShift)
function isOverShiftEnd(attendance, r) {
  const a = attendance.find(x => x.therapistId === r.therapistId);
  if (!a || a.endMin == null) return false;
  const { e } = normAttendance(a);
  return normSpan(r.end) > e;
}

// 仮押さえセル集合 → 連続レンジ [{s,e}(分)]
function holdCellsToRanges(cols) {
  const sorted = [...cols].sort((a, b) => a - b);
  const out = [];
  let st = null, prev = null;
  for (const c of sorted) {
    if (st === null) { st = prev = c; continue; }
    if (c === prev + 1) { prev = c; continue; }
    out.push({ s: BIZ_START_MIN + st * MINUTE_STEP, e: BIZ_START_MIN + (prev + 1) * MINUTE_STEP });
    st = prev = c;
  }
  if (st !== null) out.push({ s: BIZ_START_MIN + st * MINUTE_STEP, e: BIZ_START_MIN + (prev + 1) * MINUTE_STEP });
  return out;
}


/* ★V-28.9: 指名種別の報酬区分・コピー表示
 * 種別は {name, fee, category("free"|"hime"|"hon"), copyName}。
 * category未設定は名前から推定(本→hon、姫→hime、他→free)、copyName空欄は種別名そのまま。
 * 例: {name:"本料なし", fee:false, category:"hon", copyName:"本"} は
 * 送信文・レポート表示は通常の本指名と同じ、コース報酬は本指名割合、指名料は0。 */
function inferBackCategory(name) {
  const n = (name || "").trim();
  if (n === "本") return "hon";
  if (n === "姫") return "hime";
  return "free";
}
function resolveNomType(nominationType, cfgNomTypes) {
  const name = (nominationType || "").trim();
  const def = (cfgNomTypes || []).find(n => n && n.name === name);
  if (!def) return { name, fee: name === "本", category: inferBackCategory(name), copyName: name, defined: false };
  const category = ["free", "hime", "hon"].includes(def.category) ? def.category : inferBackCategory(name);
  const copyName = (def.copyName || "").trim() || name;
  return { name, fee: !!def.fee, category, copyName, defined: true };
}
function copyNominationName(nominationType, cfgNomTypes) {
  return resolveNomType(nominationType, cfgNomTypes).copyName;
}
// 指名料なし判定: 区分が本指名/姫予約で指名料OFF。ただし既存「姫」(表示も姫・料OFF)は通常運用なので除く
function isNomFeeWaived(nominationType, cfgNomTypes) {
  const d = resolveNomType(nominationType, cfgNomTypes);
  if (!d.defined || d.fee) return false;
  if (d.category !== "hon" && d.category !== "hime") return false;
  return d.copyName !== d.name || d.category === "hon";
}

/* レポート1行(PC: ReportBuilder.FormatLine 移植) */
function reportFormatLine(r, cfgNomTypes) {
  const start = fmtNormal(r.start); // ★M-V13.5: 出力統一のため24時以降は巻き戻す表記
  let dur = `${r.courseMinutes}分`;
  if ((r.extensionMinutes || 0) > 0) dur += `+${r.extensionMinutes}分`;
  const cust = (r.customer || "").trim();
  const last4 = (r.phoneLast4 || "").trim();
  const attr = (r.customerAttr || "").trim();
  const nom = copyNominationName(r.nominationType, cfgNomTypes); // ★V-28.9: 表示はコピー表示(本料なし→本)
  let attrNom = "";
  if (attr !== "" || nom !== "") attrNom = ` ${attr}/${nom} `;
  let opt = "";
  // 2000円以上の割引のみ表示(例: ［2000割］)。PAYPAYは［PAY］
  if ((r.discountAmount || 0) >= 2000) opt += `［${r.discountAmount}割］`;
  if ((r.paymentType || "").trim().toUpperCase() === "PAYPAY") opt += "［PAY］";
  const waived = isNomFeeWaived(r.nominationType, cfgNomTypes) ? "(指名料なし)" : ""; // ★V-28.9
  return `${start}～${dur}${attrNom}${cust}様${last4}${opt}${waived}`;
}

/* レポート全体(PC: ReportBuilder.Build 移植)
 * items: 予約配列(therapistName付与済み) → {text, count} */
function buildReport(items, includeA, includeB, cfgNomTypes) {
  const filtered = items.filter(r =>
    (r.type === "A" && includeA) || (r.type === "B" && includeB));
  const groups = new Map();
  for (const r of filtered) {
    const key = (r.therapistName || "").trim();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  const keys = [...groups.keys()].sort(); // Ordinal(コードポイント順)
  const lines = [];
  let first = true;
  for (const k of keys) {
    if (!first) lines.push("");
    first = false;
    lines.push(`★${k}`);
    for (const r of groups.get(k).sort((a, b) => a.start - b.start)) {
      lines.push(reportFormatLine(r, cfgNomTypes));
    }
  }
  return { text: lines.join("\n"), count: filtered.length };
}

/* セラピスト検索(PC: FilterPredicate 移植: 部分一致 or 編集距離<=2) */
function levenshtein(a, b) {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  return dp[a.length][b.length];
}
function therapistMatches(name, query) {
  const q = (query || "").trim();
  if (q === "") return true;
  const n = (name || "").trim();
  if (n === "") return false;
  if (n.toLowerCase().includes(q.toLowerCase())) return true;
  return levenshtein(n.toLowerCase(), q.toLowerCase()) <= 2;
}

/* メモ自動生成(PC: BuildMemo 移植) 顔:{}/体:{}/寛:{}/{指名料}/[{注意点}] */
function buildTherapistMemo(face, body, kan, fee, caution) {
  const c = (caution || "").trim();
  return `顔:${face}/体:${body}/寛:${kan}/${fee}/[${c}]`;
}

/* ================= 精算計算(★M-V13.5新規) ================= */

// バック率カテゴリの解決: 指名種別名 → "free" | "hime" | "hon"(F・写・その他は全てfree扱い)
function backCategoryOf(nominationType, cfgNomTypes) {
  return resolveNomType(nominationType, cfgNomTypes).category; // ★V-28.9: 設定の報酬区分を優先
}
const BACK_CATEGORY_LABEL = { free: "フリー", hime: "姫予約", hon: "本指名" };

// 千円未満の端数を基準値で丸める(端数<基準値→切り下げ、端数>=基準値→切り上げ。基準値500なら通常の四捨五入と同義)
function roundToThousand(amount, base) {
  const rem = ((Math.round(amount) % 1000) + 1000) % 1000;
  const floor1000 = Math.round(amount) - rem;
  return rem >= base ? floor1000 + 1000 : floor1000;
}

// OP金額の解決(精算専用ロジック。CFG.optionsに名前一致があればその単価。
// ★M-V13.5: 予約入力時、OPが付く場合(9割以上=MB)はopFlagを空欄のまま運用し、
// OPが付かない時だけ「無」を明示選択する運用のため、空欄は「MB」を選んだものとして扱う。
// 「無」が明示されている時だけ0円とする。)
function resolveOpPrice(opFlag, prices, cfgOptions) {
  const flag = opFlag || "";
  if (flag === "無") return 0;
  const opDef = (cfgOptions || []).find(o => o.name === flag);
  if (opDef) return Math.max(0, opDef.price || 0);
  if (flag === "有") return Math.max(0, (prices && prices.opPrice) || 0);
  // 空欄(未選択) → MBが付いているものとして扱う
  const mb = (cfgOptions || []).find(o => o.name === "MB");
  if (mb) return Math.max(0, mb.price || 0);
  return Math.max(0, (prices && prices.opPrice) || 0); // MB未設定時のフォールバック(旧互換の単一OP単価)
}

/* 予約1件の「システム計算上の預かり金期待値」(コース+延長+OP+指名料-割引)。
 * ★M-V13.5: 精算では resolveOpPrice の空欄=MB前提で再計算するため、
 * 予約保存時に凍結された r.totalAmount(空欄=OPなし0円で計算されている)は使わない。 */
function calcExpectedDeposit(r, prices, cfgOptions, cfgNomTypes, therapist) {
  const courseAmount = (prices.coursePrice && prices.coursePrice[r.courseMinutes]) || 0;
  const unit = Math.max(1, prices.extensionUnitMinutes);
  const units = Math.floor(Math.max(0, r.extensionMinutes || 0) / unit);
  const extAmount = units * Math.max(0, prices.extensionUnitPrice || 0);
  const opAmount = resolveOpPrice(r.opFlag, prices, cfgOptions);
  const nomDef = (cfgNomTypes || []).find(n => n.name === r.nominationType);
  const applyFee = nomDef ? !!nomDef.fee : r.nominationType === "本";
  const nomFeeAmount = applyFee ? Math.max(0, (therapist && therapist.nominationFee) || 0) : 0;
  const discount = Math.max(0, r.discountAmount || 0);
  return courseAmount + extAmount + opAmount + nomFeeAmount - discount;
}

/* 1日分(1セラピスト)の精算サマリを計算
 * reservations: そのセラピスト・その日の予約配列
 * rates: {free,hime,hon}(%。null/""は未設定)
 * entry: {startingCash, transportFee, miscName, miscAmount, deposits:{予約id: 入力された預かり金}}
 * 戻り値: 画面表示・送信文生成に使う集計値一式 */
function buildSeisanSummary(reservations, prices, rates, cfgOptions, cfgNomTypes, therapist, entry, roundBaseWoman, roundBaseShop) {
  const courseGroups = new Map(); // courseMinutes -> Map(category -> {count, amount})
  const extGroups = new Map(); // ★M-V13.5: 延長をコースと合算せず別区分で集計 category -> {count, amount}
  const nomFeeGroups = new Map(); // 指名種別名 -> {count, amount}
  let opCount = 0, opAmount = 0;
  let womanRawTotal = 0;
  let depositTotal = 0;
  const depositMismatches = [];
  const missingRateCategories = new Set();

  for (const r of reservations) {
    const category = backCategoryOf(r.nominationType, cfgNomTypes); // ★V-28.9
    const rateVal = rates ? rates[category] : null;
    const hasRate = rateVal != null && rateVal !== "";
    if (!hasRate) missingRateCategories.add(category);
    const rateNum = hasRate ? Number(rateVal) : 0;

    const courseAmount = (prices.coursePrice && prices.coursePrice[r.courseMinutes]) || 0;
    const courseReward = hasRate ? Math.round(courseAmount * rateNum / 100) : 0;

    const unit = Math.max(1, prices.extensionUnitMinutes);
    const units = Math.floor(Math.max(0, r.extensionMinutes || 0) / unit);
    const unitPrice = Math.max(0, prices.extensionUnitPrice || 0);
    let extReward = 0;
    for (let i = 0; i < units; i++) {
      extReward += hasRate ? Math.max(3000, Math.round(unitPrice * rateNum / 100)) : 0;
    }

    const opAmt = resolveOpPrice(r.opFlag, prices, cfgOptions);
    const nomDef = (cfgNomTypes || []).find(n => n.name === r.nominationType);
    const applyFee = nomDef ? !!nomDef.fee : r.nominationType === "本"; // 旧データ互換
    const nomFeeAmt = applyFee ? Math.max(0, (therapist && therapist.nominationFee) || 0) : 0;

    if (!courseGroups.has(r.courseMinutes)) courseGroups.set(r.courseMinutes, new Map());
    const cg = courseGroups.get(r.courseMinutes);
    if (!cg.has(category)) cg.set(category, { count: 0, amount: 0 });
    const slot = cg.get(category);
    slot.count += 1;
    slot.amount += courseReward; // ★M-V13.5: 延長は含めない(別区分で集計する)

    if (extReward > 0) { // ★M-V13.5: 延長分は「延長」として別枠に、20分単位ごとに1本として集計
      if (!extGroups.has(category)) extGroups.set(category, { count: 0, amount: 0 });
      const eg = extGroups.get(category);
      eg.count += units;
      eg.amount += extReward;
    }

    if (applyFee && nomFeeAmt > 0) {
      const label = copyNominationName(r.nominationType, cfgNomTypes); // ★V-28.9
      if (!nomFeeGroups.has(label)) nomFeeGroups.set(label, { count: 0, amount: 0 });
      const g = nomFeeGroups.get(label);
      g.count += 1; g.amount += nomFeeAmt;
    }

    if (opAmt > 0) { opCount += 1; opAmount += opAmt; }

    womanRawTotal += courseReward + extReward + nomFeeAmt + opAmt;

    const entered = entry && entry.deposits ? entry.deposits[r.id] : undefined;
    const expected = calcExpectedDeposit(r, prices, cfgOptions, cfgNomTypes, therapist); // ★M-V13.5: OPの空欄=MB前提で再計算
    if (entered != null && entered !== "") {
      depositTotal += Number(entered);
      if (expected != null && Number(entered) !== expected) {
        depositMismatches.push({ reservationId: r.id, expected, entered: Number(entered) });
      }
    }
  }

  const transportFee = Math.max(0, (entry && entry.transportFee) || 0);
  const miscAmount = Math.max(0, (entry && entry.miscAmount) || 0);
  const miscName = (entry && entry.miscName) || "";

  womanRawTotal += transportFee - miscAmount;
  const womanRounded = roundToThousand(womanRawTotal, roundBaseWoman);

  const shopCutRaw = depositTotal - womanRawTotal;
  const shopCutRounded = roundToThousand(shopCutRaw, roundBaseShop);

  const startingCash = Math.max(0, (entry && entry.startingCash) || 0);
  const change = startingCash + shopCutRounded;

  const catOrder = ["free", "hime", "hon"];
  const groups = [...courseGroups.keys()].sort((a, b) => a - b).map(cm => {
    const cg = courseGroups.get(cm);
    const rows = catOrder.filter(cat => cg.has(cat)).map(cat => ({
      category: cat, label: BACK_CATEGORY_LABEL[cat], count: cg.get(cat).count, amount: cg.get(cat).amount
    }));
    return { courseMinutes: cm, rows };
  });
  const extRows = catOrder.filter(cat => extGroups.has(cat)).map(cat => ({ // ★M-V13.5
    category: cat, label: BACK_CATEGORY_LABEL[cat], count: extGroups.get(cat).count, amount: extGroups.get(cat).amount
  }));
  const nomFeeRows = [...nomFeeGroups.entries()].map(([label, g]) => ({ label: `${label}指名数`, count: g.count, amount: g.amount }));

  return {
    groups, extRows, nomFeeRows, opCount, opAmount, transportFee, miscName, miscAmount,
    womanRawTotal, womanRounded, depositTotal, shopCutRaw, shopCutRounded,
    startingCash, change, depositMismatches, missingRateCategories: [...missingRateCategories]
  };
}

/* アラート②: バック率設定ミスの疑い(女性給の生合計が、預かり金合計に対する下限比率を下回っていないか。
   通常は女性給(B)が店落ち(C)を上回るのが正常(B>=depositTotal×閾値%)なので、下回ったら異常) */
function checkBackRateAlert(summary, alertMode, alertFixedPercent, rates) {
  if (!summary.depositTotal) return false;
  let thresholdPercent = alertFixedPercent;
  if (alertMode === "minRate") {
    const vals = ["free", "hime", "hon"].map(k => rates ? rates[k] : null)
      .filter(v => v != null && v !== "").map(Number);
    if (vals.length) thresholdPercent = Math.min(...vals);
  }
  return summary.womanRawTotal < summary.depositTotal * (thresholdPercent / 100);
}

/* 精算送信文の生成(コース分数の短い順→カテゴリはフリー→姫→本の順。0件/0円の行は省略) */
function buildSeisanMessage(therapistName, summary, fmt) {
  const lines = [];
  if (fmt && fmt.header && fmt.header.trim()) { lines.push(fmt.header); lines.push(""); }
  lines.push(`報酬【${therapistName}】`);
  lines.push("");
  for (const g of summary.groups) {
    lines.push(`${g.courseMinutes}分`);
    for (const row of g.rows) lines.push(`${row.label}→${row.count}本→${row.amount}円`);
    lines.push("");
  }
  if (summary.extRows && summary.extRows.length) { // ★M-V13.5: 延長はコースと分けて独立の区分で出力
    lines.push("延長");
    for (const row of summary.extRows) lines.push(`${row.label}→${row.count}本→${row.amount}円`);
    lines.push("");
  }
  const extraLines = [];
  for (const row of summary.nomFeeRows) extraLines.push(`${row.label}→${row.count}本→${row.amount}円`);
  if (summary.opCount > 0) extraLines.push(`OP　　→${summary.opCount}本→${summary.opAmount}円`);
  if (summary.transportFee > 0) extraLines.push(`交通費　→${summary.transportFee}円`);
  if (summary.miscAmount > 0 && summary.miscName.trim()) extraLines.push(`${summary.miscName}→ー${summary.miscAmount}円`);
  if (extraLines.length) { lines.push(...extraLines); lines.push(""); }
  lines.push(`合計      →${summary.womanRawTotal}円`);
  lines.push(`単数四捨五入【本日の報酬】→${summary.womanRounded}円`);
  lines.push(`釣り銭→${summary.change}円`);
  if (fmt && fmt.footer && fmt.footer.trim()) { lines.push(""); lines.push(fmt.footer); }
  return lines.join("\n");
}

/* ================= Node テスト用エクスポート ================= */
if (typeof module !== "undefined") {
  module.exports = {
    parseBizTime, fmtBiz, fmtNormal, getBusinessDate, mapNowToBizMin, defaultBaseMin, nowBizMinExact, checkStartTooSoon,
    parseIntervalMinutes, tryFindEarliestSlot, maxText, sanName, padName,
    toFullWidthSpaces, padNameFullWidthSpaces, snsNameWidth, computeNextTherapistId, normalizeNominationFees, buildCustomerCopy,
    calcEnd, calcTotal, findOverlaps, isOverShiftEnd, holdCellsToRanges, normAttendance,
    reportFormatLine, buildReport, levenshtein, therapistMatches, buildTherapistMemo,
    findSlotForCourse, maxTextEx, findLastSlotForCourse,
    backCategoryOf, inferBackCategory, resolveNomType, copyNominationName, isNomFeeWaived, buildTherapistMessage, roundToThousand, resolveOpPrice, calcExpectedDeposit, buildSeisanSummary, checkBackRateAlert, buildSeisanMessage,
    therapistSurname, matchShiftItems, parseShiftTimeRange, computeFreeSlots, formatFreeSlot,
    buildFreeSlotsText, sortSouatariRows, shouldAutoApplyShift, nextDayTargetKey
  };
}
if (typeof window === "undefined") {
  // Node環境ではここで終了(以降はブラウザUI)
} else {

/* =====================================================================
 * ここからブラウザUI
 * ===================================================================== */

/* ================= 永続化(localStorage) ================= */
const LS = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); return true; }
    catch (e) { alert("保存に失敗しました: " + e.message); return false; }
  }
};
const K = {
  therapists: "este.therapists",
  attendance: d => `este.attendance.${d}`,
  reservations: d => `este.reservations.${d}`,
  holds: d => `este.holds.${d}`,
  sendQueue: "este.sendQueue",
  prices: "este.prices",
  discounts: "este.discounts",
  snsFormat: "este.snsFormat",
  sendFormat: "este.sendFormat", // ★M-V12: 送信文フォーマット(PC V4.0〜と共通・同期対象)
  seisan: d => `este.seisan.${d}`,        // ★M-V13.5: 精算データ(当日限り)
  seisanFormat: "este.seisanFormat",      // ★M-V13.5: 精算送信文フォーマット
  seq: "este.therapistSeq"
};

function loadTherapists() { return LS.get(K.therapists, []); }
function touchMeta(key) { LS.set("este.meta." + key, Date.now()); }
function saveTherapists(list) { LS.set(K.therapists, list); touchMeta(K.therapists); }
function loadAttendance(d) { return LS.get(K.attendance(d), []); }
function saveAttendance(d, list) { LS.set(K.attendance(d), list); touchMeta(K.attendance(d)); }
function loadReservations(d) { return LS.get(K.reservations(d), []); }
function saveReservations(d, list) { LS.set(K.reservations(d), list); touchMeta(K.reservations(d)); }
function loadSeisan(d) { return LS.get(K.seisan(d), []); } // ★M-V13.5
function saveSeisan(d, list) { LS.set(K.seisan(d), list); touchMeta(K.seisan(d)); } // ★M-V13.5
const DEFAULT_SEISAN_FORMAT = { // ★M-V13.5
  header: "本日の、報酬をお送りいたします！\n後ほど、ご確認を宜しくお願い致します🙆‍♂️",
  footer: "この後、ルーム使用をしますので\n電気、エアコンはつけたままで大丈夫です🙇‍♂️\n補充、清掃、洗濯などは\nお願い致します🙆‍♂️"
};
function loadSeisanFormat() { // ★M-V13.5
  const f = LS.get(K.seisanFormat, null);
  if (!f) return JSON.parse(JSON.stringify(DEFAULT_SEISAN_FORMAT));
  return { header: typeof f.header === "string" ? f.header : DEFAULT_SEISAN_FORMAT.header,
    footer: typeof f.footer === "string" ? f.footer : DEFAULT_SEISAN_FORMAT.footer };
}
function saveSeisanFormat(f) { LS.set(K.seisanFormat, f); touchMeta(K.seisanFormat); } // ★M-V13.5
function loadHolds(d) { return LS.get(K.holds(d), []); }
function saveHolds(d, list) { LS.set(K.holds(d), list); touchMeta(K.holds(d)); }
function loadSendQueue() { return LS.get(K.sendQueue, {}); }
function saveSendQueue(q) { LS.set(K.sendQueue, q); }
function loadPrices() {
  return LS.get(K.prices, {
    coursePrice: { 60: 15000, 80: 20000, 100: 25000, 120: 30000 },
    extensionUnitMinutes: 20, extensionUnitPrice: 5000, opPrice: 5000
  });
}
function savePrices(p) { LS.set(K.prices, p); touchMeta(K.prices); }
function saveDiscounts(d) { LS.set(K.discounts, d); touchMeta(K.discounts); }
const DEFAULT_SETTINGS = {
  staffs: [],
  attrs: ["N", "R"],
  nomTypes: [ // ★V-28.9: category=報酬区分、copyName=コピー表示(空欄は種別名)
    { name: "F", fee: false, category: "free", copyName: "" }, { name: "写", fee: false, category: "free", copyName: "" },
    { name: "本", fee: true, category: "hon", copyName: "" }, { name: "姫", fee: false, category: "hime", copyName: "" }
  ],
  options: [{ name: "有", price: 5000 }],
  nominationFees: [1000, 2000], // ★V-27.11: セラピスト別指名料の選択肢
  shiftReceiver: { url: "", token: "" }, // ★V-28: シフト受け口(翌日準備)
  freeSlotEndThresholdHours: 3, // ★V-28: 空き枠の終了時刻表示の閾値(時間)
  areas: ["A", "B"],
  calc: { prep: 15, defaultInterval: 20, roundTo: 5 },
  seisan: { roundBaseWoman: 500, roundBaseShop: 750, alertMode: "fixed", alertFixedPercent: 50 } // ★M-V13.5
};
function loadSettings() {
  const s = LS.get("este.settings", null);
  if (!s) return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  // 欠損補完(旧バージョンからの移行)
  const d = DEFAULT_SETTINGS;
  return {
    staffs: Array.isArray(s.staffs) ? s.staffs : [],
    attrs: Array.isArray(s.attrs) && s.attrs.length ? s.attrs : d.attrs.slice(),
    nomTypes: Array.isArray(s.nomTypes) && s.nomTypes.length ? s.nomTypes : JSON.parse(JSON.stringify(d.nomTypes)),
    options: Array.isArray(s.options) ? s.options : JSON.parse(JSON.stringify(d.options)),
    nominationFees: normalizeNominationFees(s.nominationFees),
    shiftReceiver: { // ★V-28
      url: s.shiftReceiver && typeof s.shiftReceiver.url === "string" ? s.shiftReceiver.url : "",
      token: s.shiftReceiver && typeof s.shiftReceiver.token === "string" ? s.shiftReceiver.token : ""
    },
    freeSlotEndThresholdHours: Number.isFinite(s.freeSlotEndThresholdHours) && s.freeSlotEndThresholdHours >= 0
      ? s.freeSlotEndThresholdHours : d.freeSlotEndThresholdHours,
    areas: Array.isArray(s.areas) && s.areas.length ? s.areas : d.areas.slice(),
    calc: {
      prep: s.calc && Number.isFinite(s.calc.prep) ? s.calc.prep : d.calc.prep,
      defaultInterval: s.calc && Number.isFinite(s.calc.defaultInterval) ? s.calc.defaultInterval : d.calc.defaultInterval,
      roundTo: s.calc && Number.isFinite(s.calc.roundTo) && s.calc.roundTo >= 1 ? s.calc.roundTo : d.calc.roundTo
    },
    seisan: { // ★M-V13.5
      roundBaseWoman: s.seisan && Number.isFinite(s.seisan.roundBaseWoman) ? s.seisan.roundBaseWoman : d.seisan.roundBaseWoman,
      roundBaseShop: s.seisan && Number.isFinite(s.seisan.roundBaseShop) ? s.seisan.roundBaseShop : d.seisan.roundBaseShop,
      alertMode: s.seisan && (s.seisan.alertMode === "fixed" || s.seisan.alertMode === "minRate") ? s.seisan.alertMode : d.seisan.alertMode,
      alertFixedPercent: s.seisan && Number.isFinite(s.seisan.alertFixedPercent) ? s.seisan.alertFixedPercent : d.seisan.alertFixedPercent
    }
  };
}
function saveSettings(s) { LS.set("este.settings", s); touchMeta("este.settings"); }
let CFG = null; // 起動時と設定保存時に更新
function loadDiscounts() { return LS.get(K.discounts, [0, 1000, 2000, 3000, 5000]); }
function loadSnsFormat() { return LS.get(K.snsFormat, { header: "", footer: "" }); }
function saveSnsFormat(f) { LS.set(K.snsFormat, f); }

/* ★M-V12: 送信文フォーマット(セラピスト向け)。PC版 V4.0〜 と同一のJSON構造・同一の出力。
   attrMap: 属性表示ルール [{input:属性, nom:指名, output:表示}] 空欄は任意一致・上から先勝ち
   nomPhrases: 指名文言 [{input:指名種別, output:文言}] */
const DEFAULT_SEND_FORMAT = {
  therapistTemplate:
    "ご予約いただきまして、\n" +
    "{開始}〜{分}分\n" +
    "{属性}　{顧客名}様\n" +
    "{金額}円+オプション確認お願いします！\n" +
    "\n" +
    "{割引}円割引適用になります🙏\n" +
    "{指名文言}\n" +
    "よろしくお願いいたします🙏",
  // ★V-27.15: 事前予約メモ用。未設定の旧データでは「{日付}({曜日})＋通常テンプレート」を自動生成する
  memoTemplate: "",
  attrMap: [
    { input: "", nom: "本", output: "本指名" },
    { input: "", nom: "姫", output: "姫予約" },
    { input: "R", nom: "", output: "リピーター" },
    { input: "N", nom: "", output: "新規" }
  ],
  nomPhrases: [
    { input: "本", output: "本指名様、ありがとうございます！" }
  ]
};
function loadSendFormat() {
  const raw = LS.get(K.sendFormat, null);
  const d = JSON.parse(JSON.stringify(DEFAULT_SEND_FORMAT));
  if (!raw || typeof raw !== "object") { d.memoTemplate = `{日付}({曜日})\n${d.therapistTemplate}`; return d; }
  const c = {
    therapistTemplate: typeof raw.therapistTemplate === "string" && raw.therapistTemplate.trim()
      ? raw.therapistTemplate : d.therapistTemplate,
    attrMap: Array.isArray(raw.attrMap) ? raw.attrMap : [],
    nomPhrases: Array.isArray(raw.nomPhrases) ? raw.nomPhrases : []
  };
  c.memoTemplate = typeof raw.memoTemplate === "string" && raw.memoTemplate.trim()
    ? raw.memoTemplate : `{日付}({曜日})\n${c.therapistTemplate}`;
  // 正規化(PC: NormalizeSendFormat と同一): 3項目すべて空の行は除去
  c.attrMap = c.attrMap
    .filter(r => r && typeof r === "object")
    .map(r => ({ input: String(r.input ?? "").trim(), nom: String(r.nom ?? "").trim(), output: String(r.output ?? "").trim() }))
    .filter(r => r.input !== "" || r.nom !== "" || r.output !== "");
  c.nomPhrases = c.nomPhrases
    .filter(m => m && typeof m === "object")
    .map(m => ({ input: String(m.input ?? "").trim(), output: String(m.output ?? "").trim() }))
    .filter(m => m.input !== "");
  // PC V4.0/4.1 の旧初期値(R/Nの2行のみ)なら新初期値へ自動アップグレード(PC: LoadSendFormat と同一)
  if (c.attrMap.length === 2 &&
      c.attrMap[0].input === "R" && c.attrMap[0].nom === "" && c.attrMap[0].output === "リピーター" &&
      c.attrMap[1].input === "N" && c.attrMap[1].nom === "" && c.attrMap[1].output === "新規") {
    c.attrMap = JSON.parse(JSON.stringify(d.attrMap));
  }
  return c;
}
function saveSendFormat(f) { LS.set(K.sendFormat, f); touchMeta(K.sendFormat); }
function nextTherapistId() {
  // ★V-27.9: 端末の連番だけでなく、同期で受信済みの既存IDも見て採番する(ID衝突防止)
  const n = computeNextTherapistId(LS.get(K.seq, 0), loadTherapists());
  LS.set(K.seq, n); return n;
}
function newGuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

function AREAS() { return CFG.areas; }
function loadCurrentStaff() { return LS.get("este.currentStaff", ""); }
function saveCurrentStaff(v) { LS.set("este.currentStaff", v); }
function refreshStaffChip() {
  const cur = loadCurrentStaff();
  document.getElementById("staffLink").textContent = "担当: " + (cur || "-");
}
function IV(t) { return parseIntervalMinutes(t.interval, CFG.calc.defaultInterval); }
CFG = loadSettings();

/* ================= アプリ状態 ================= */
const state = {
  dateKey: getBusinessDate(new Date()),
  mode: "accept",        // accept | hold
  therapists: [],
  attendance: [],
  reservations: [],
  holdCells: {},         // therapistId -> Set(col)
  shortestBaseMin: null, // 最短パネルの基準(分)
  seisan: [],             // ★M-V13.5: 精算データ(当日限り)
  editing: null,         // {id} 編集中予約
  // ★V-27: Firestore同期・役割モード
  role: LS.get("este.role", null),              // "input" | "reception" | null(未設定)
  deviceName: LS.get("este.deviceName", ""),    // 端末名(devicesドキュメント用)
  fbStatus: "connecting", // connecting | connected | local
  fbUid: null,
  pendingResIds: new Set(), // サーバー未確定(同期待ち)の予約id
  countWarning: ""          // 件数突合せの異常メッセージ
};

function presentTherapists() {
  const out = [];
  for (const a of state.attendance) {
    const t = state.therapists.find(x => x.id === a.therapistId);
    if (t) out.push({ t, a });
  }
  // ★V-27.4: 並び順を固定ルール化する(従来は保存・同期の都合でバラバラだった)
  //  1) エリア(ラベル)でグループ化し、グループ順は「設定のエリア一覧」の並び順
  //  2) グループ内は出勤開始が早い順
  //  3) 開始が同じ場合は勤務時間(退勤-出勤)が短い順
  //  4) すべて同じ場合は元の順序を維持(安定ソート)
  const areas = AREAS();
  const areaRank = a => {
    const i = areas.indexOf(a.area || "");
    return i >= 0 ? i : areas.length;
  };
  out.sort((x, y) => {
    const g = areaRank(x.a) - areaRank(y.a);
    if (g !== 0) return g;
    const ux = x.a.undecided ? 1 : 0, uy = y.a.undecided ? 1 : 0; // ★V-27.15: 時間未定は後ろ
    if (ux !== uy) return ux - uy;
    const nx = normAttendance(x.a), ny = normAttendance(y.a);
    if (nx.s !== ny.s) return nx.s - ny.s;
    return (nx.e - nx.s) - (ny.e - ny.s);
  });
  return out;
}

function reloadDate() {
  state.attendance = loadAttendance(state.dateKey);
  state.reservations = loadReservations(state.dateKey);
  state.seisan = loadSeisan(state.dateKey); // ★M-V13.5
  state.holdCells = {};
  for (const h of loadHolds(state.dateKey)) {
    const col = Math.floor((normSpan(h.startMin) - BIZ_START_MIN) / MINUTE_STEP);
    if (col < 0 || col >= COLUMNS) continue;
    (state.holdCells[h.therapistId] ||= new Set()).add(col);
  }
  state.shortestBaseMin = defaultBaseMin(state.dateKey, new Date(), CFG.calc.roundTo);
  render();
  refreshSendBadge();
}

/* ================= 送信待機(登録・状態のみ / 一覧UIはM-V2) ================= */
function enqueueSend(id, date, advance) {
  const q = loadSendQueue();
  q[id] = q[id] || { date: date || state.dateKey, customer: false, therapist: false };
  if (date) q[id].date = date;
  if (advance) q[id].advance = true;
  saveSendQueue(q);
}
function dequeueSend(id) {
  const q = loadSendQueue(); delete q[id]; saveSendQueue(q);
}
function setSendStatus(id, c, t, date, advance) {
  const q = loadSendQueue();
  if (!q[id]) q[id] = { date: date || state.dateKey, customer: false, therapist: false };
  if (date) q[id].date = date;
  if (advance) q[id].advance = true;
  q[id].customer = c; q[id].therapist = t;
  saveSendQueue(q);
}
function getSendStatus(id) {
  const q = loadSendQueue();
  if (!q[id]) return { tracked: false, customer: false, therapist: false, advance: false };
  return { tracked: true, customer: !!q[id].customer, therapist: !!q[id].therapist, advance: !!q[id].advance, date: q[id].date };
}
function findQueueReservation(entry, id) {
  // ★V-27: Firestore購読で得た他日付の予約キャッシュを優先し、無ければ端末内データを見る
  const cache = fbResCache.get(entry.date);
  if (cache && cache.has(id)) return cache.get(id);
  const list = loadReservations(entry.date);
  return list.find(r => r.id === id) || null;
}
// 未送信一覧: 予約実体と結合する。
// ★V-27: 予約本体が見つからない送信待機(孤児)は、V-26の「黙ってキューから消す」を廃止し、
// 警告表示のために残す(仕様書§3)。同期待ち(サーバー未確定)の予約は pendingSync を付け、送信対象にしない。
function loadPendingSends() {
  const q = loadSendQueue();
  const out = [];
  for (const [id, entry] of Object.entries(q)) {
    if (entry.customer && entry.therapist) continue;
    if (entry.advance && entry.therapist) continue; // ★V-27.15: 事前予約はメモ貼り付け済みで完了(顧客送信なし)
    const r = findQueueReservation(entry, id);
    if (!r) {
      out.push({
        id, date: entry.date, startMin: 0, orphan: true, advance: !!entry.advance,
        therapistName: "", customer: "", phoneLast4: "",
        customerDone: !!entry.customer, therapistDone: !!entry.therapist
      });
      continue;
    }
    const t = state.therapists.find(x => x.id === r.therapistId);
    out.push({
      id, date: entry.date, startMin: r.start, advance: !!(entry.advance || r.advance),
      therapistName: t ? t.name : "",
      customer: r.customer, phoneLast4: r.phoneLast4,
      customerDone: !!entry.customer, therapistDone: !!entry.therapist,
      pendingSync: state.pendingResIds.has(id),
      res: r
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
}
function countPendingSends() {
  // バッジは「今すぐ送信できる件数」+「要確認の孤児」。同期待ちは確定するまで数えない。
  return loadPendingSends().filter(it => it.orphan || !it.pendingSync).length;
}
function refreshSendBadge() {
  const el = document.getElementById("sendBadge");
  const n = countPendingSends();
  el.textContent = n;
  el.style.display = n > 0 ? "inline-block" : "none";
  document.getElementById("btnSendQueue").classList.toggle("alert", n > 0);
}

/* ================= レンダリング ================= */
const CELL_W = 22, ROW_H = 56, LEFT_W = 132, HEAD_H = 26; // ★V-26.3: 本数バッジ追加で名前が切れるため左列を96→132に拡大
const X = min => Math.round((min - BIZ_START_MIN) / MINUTE_STEP * CELL_W);

function render() {
  document.getElementById("dateLabel").textContent = fmtDateLabel(state.dateKey);
  document.getElementById("modeLink").textContent = state.mode === "hold" ? "仮押さえ" : "受付";
  document.getElementById("modeLink").classList.toggle("holdmode", state.mode === "hold");

  const rows = document.getElementById("rows");
  rows.innerHTML = "";
  const present = presentTherapists();
  const inner = document.getElementById("ttInner");
  inner.style.width = (LEFT_W + COLUMNS * CELL_W) + "px";

  if (present.length === 0) {
    rows.innerHTML = `<div class="empty">出勤登録がありません。<br>右上の「出勤」から登録してください。</div>`;
  }

  present.forEach(({ t, a }, rowIdx) => {
    const { s: attS, e: attE } = normAttendance(a);
    const row = document.createElement("div");
    row.className = "row";
    const cautionLine = (t.caution || "").split(/\r?\n/)[0] || "";
    const areaTag = AREAS().includes(a.area) ? `<span class="area-tag">${a.area}</span>` : "";
    // ★V-26.1: その日にそのセラピストへ入っている予約の合計本数(仮押さえは含めない)
    const resCount = state.reservations.filter(r => r.therapistId === t.id).length;
    row.innerHTML = `<div class="th-name"><span class="nm"><span class="nm-text">${areaTag}${esc(t.name)}</span><span class="cnt-badge${resCount === 0 ? " zero" : ""}">${resCount}本</span></span><small>${a.undecided ? "時間未定" : `${fmtBiz(a.startMin ?? BIZ_START_MIN)}〜${fmtBiz(a.endMin ?? 30 * 60)}`}</small>${cautionLine ? `<small class="cau">${esc(cautionLine)}</small>` : ""}</div>`;
    row.querySelector(".th-name").addEventListener("click", () => openCautionEditor(t.id));
    const cells = document.createElement("div");
    cells.className = "cells";

    // 縦線
    for (let h = 0; h <= 24; h++) {
      const v = document.createElement("div");
      v.className = "vline h"; v.style.left = (h * 6 * CELL_W) + "px";
      cells.appendChild(v);
      if (h < 24) for (let k = 1; k < 6; k++) {
        const v2 = document.createElement("div");
        v2.className = "vline"; v2.style.left = (h * 6 * CELL_W + k * CELL_W) + "px";
        cells.appendChild(v2);
      }
    }
    // 出勤外グレー
    addBlock(cells, "off", 0, X(attS));
    addBlock(cells, "off", X(Math.min(attE, BIZ_END_MIN + 1)), COLUMNS * CELL_W - X(Math.min(attE, BIZ_END_MIN + 1)));

    // インターバル(黄): 各予約の終了〜終了+IV、次予約開始でクリップ
    const myRes = state.reservations.filter(r => r.therapistId === t.id)
      .map(r => ({ ...r, s: normSpan(r.start), e: normSpan(r.end) }))
      .sort((x, y) => x.s - y.s);
    const iv = IV(t);
    for (const r of myRes) {
      let ge = r.e + iv;
      const nexts = myRes.filter(x => x.s > r.e).map(x => x.s);
      if (nexts.length) ge = Math.min(ge, Math.min(...nexts));
      if (ge > r.e) {
        const d = document.createElement("div");
        d.className = "itv";
        d.style.left = X(r.e) + "px"; d.style.width = Math.max(CELL_W / 2, X(ge) - X(r.e)) + "px";
        cells.appendChild(d);
      }
    }

    // 予約ブロック
    for (const r of myRes) {
      const d = document.createElement("div");
      // ★V-27: サーバー未確定(同期待ち)の予約は破線枠+「同期待ち」タグで判別できるようにする
      const isPending = state.pendingResIds.has(r.id);
      d.className = "res " + (r.type === "A" ? "A" : "B") + (isPending ? " pending" : "");
      d.style.left = X(r.s) + "px";
      d.style.width = Math.max(CELL_W * 3, X(Math.min(r.e, BIZ_END_MIN + 1)) - X(r.s)) + "px";
      let badge = "";
      if (copyNominationName(r.nominationType, CFG.nomTypes) === "本") badge = "［本］"; // ★V-28.9
      else if (!r.nominationType) badge = "［未］";
      const line2 = `${fmtBiz(r.s)}〜${fmtBiz(r.e)}（${fmtBiz(r.e + iv)}〜）`;
      d.innerHTML = `<b>${esc(r.customer)}<span class="bd${badge === "［本］" ? " red" : ""}">${badge}</span> ${esc(r.phoneLast4)}</b><span>${line2}</span>${isPending ? `<span class="pend-tag">同期待ち</span>` : ""}`;
      d.addEventListener("click", ev => { ev.stopPropagation(); openReservationForm(r.id); });
      cells.appendChild(d);
    }

    // 仮押さえ(赤帯)
    const set = state.holdCells[t.id];
    if (set && set.size) {
      for (const rg of holdCellsToRanges(set)) {
        const d = document.createElement("div");
        d.className = "hold";
        d.style.left = X(rg.s) + "px"; d.style.width = (X(rg.e) - X(rg.s)) + "px";
        cells.appendChild(d);
      }
    }

    // セルタップ
    cells.addEventListener("click", ev => {
      const rect = cells.getBoundingClientRect();
      const col = Math.max(0, Math.min(COLUMNS - 1, Math.floor((ev.clientX - rect.left) / CELL_W)));
      if (state.mode === "hold") {
        toggleHold(t.id, col);
      } else {
        const startMin = BIZ_START_MIN + col * MINUTE_STEP;
        openReservationForm(null, { therapistId: t.id, startMin, lockTherapist: true });
      }
    });

    row.appendChild(cells);
    rows.appendChild(row);
  });

  // 現在時刻ライン
  const old = document.getElementById("nowline");
  if (old) old.remove();
  if (state.dateKey === getBusinessDate(new Date())) {
    const nowMin = mapNowToBizMin(new Date()) + (new Date().getMinutes() % 10); // 分精度
    const nl = document.createElement("div");
    nl.id = "nowline"; nl.className = "nowline";
    nl.style.left = (LEFT_W + X(nowMin)) + "px";
    inner.appendChild(nl);
  }
}

function addBlock(parent, cls, left, width) {
  if (width <= 0) return;
  const d = document.createElement("div");
  d.className = cls;
  d.style.left = left + "px"; d.style.width = width + "px";
  parent.appendChild(d);
}
// ★V-27.3: ひらがな→カタカナ変換(顧客名はカタカナ登録がルールのため、保存時に自動変換する)
function hiraToKata(s) {
  return String(s || "").replace(/[ぁ-ゖゝゞ]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0x60));
}
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmtDateLabel(key) {
  const d = dateKeyToDate(key);
  const w = "日月火水木金土"[d.getDay()];
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} (${w})`;
}

/* ================= 仮押さえ ================= */
function toggleHold(tid, col) {
  const set = (state.holdCells[tid] ||= new Set());
  if (set.has(col)) set.delete(col); else set.add(col);
  persistHolds();
  render();
}
function persistHolds() {
  const items = [];
  for (const [tid, set] of Object.entries(state.holdCells)) {
    for (const col of set) items.push({ therapistId: Number(tid), startMin: BIZ_START_MIN + col * MINUTE_STEP });
  }
  saveHolds(state.dateKey, items);
}

/* ================= 日付操作 ================= */
function shiftDate(days) {
  const d = dateKeyToDate(state.dateKey);
  d.setDate(d.getDate() + days);
  state.dateKey = toDateKey(d);
  reloadDate();
}
document.getElementById("prevDay").addEventListener("click", () => shiftDate(-1));
document.getElementById("nextDay").addEventListener("click", () => shiftDate(1));
document.getElementById("dateLabel").addEventListener("click", () => {
  const inp = document.getElementById("datePick");
  inp.value = state.dateKey;
  try { if (inp.showPicker) { inp.showPicker(); return; } } catch {}
  inp.focus(); inp.click();
});
document.getElementById("datePick").addEventListener("change", e => {
  if (e.target.value) { state.dateKey = e.target.value; reloadDate(); }
});
document.getElementById("modeLink").addEventListener("click", () => {
  state.mode = state.mode === "accept" ? "hold" : "accept";
  render();
});

/* ================= 現在時刻ジャンプ ================= */
document.getElementById("btnNow").addEventListener("click", () => {
  closeSheets();
  const target = (state.dateKey === getBusinessDate(new Date())) ? mapNowToBizMin(new Date()) : BIZ_START_MIN;
  const tt = document.getElementById("tt");
  tt.scrollLeft = Math.max(0, LEFT_W + X(target) - tt.clientWidth / 2);
});

/* ================= 出勤登録 ================= */
const attSheet = document.getElementById("attSheet");
document.getElementById("btnAttendance").addEventListener("click", () => { closeSheets(); openAttendance(); });

/* 出勤登録: 検索して追加方式(M-V10)
 * 上部の検索(部分一致+あいまい一致)から候補をタップして行を追加する。
 * 追加済みの行: 名前(固定) / 出勤 / 終了 / エリア / 削除 */
function attAddedIds() {
  return new Set([...document.querySelectorAll("#attRows .att-entry")]
    .map(el => Number(el.dataset.tid)));
}
function attRefreshEmpty() {
  const empty = document.getElementById("attEmpty");
  empty.classList.toggle("show", document.querySelectorAll("#attRows .att-entry").length === 0);
}
function attAddRow(t, cur, focusStart) {
  const body = document.getElementById("attRows");
  const wrap = document.createElement("div"); // ★M-V13.5: 出勤行+SNS表示補足をまとめる当日限りの入れ物
  wrap.className = "att-entry";
  wrap.dataset.tid = String(t.id);
  const tr = document.createElement("div");
  tr.className = "att-row";
  const nm = document.createElement("div");
  nm.className = "nm-label";
  nm.textContent = t.name;
  const s = document.createElement("input");
  s.placeholder = "出勤"; s.inputMode = "numeric"; s.className = "tm";
  const e = document.createElement("input");
  e.placeholder = "終了"; e.inputMode = "numeric"; e.className = "tm";
  const ar = document.createElement("select");
  ar.className = "ar";
  // ★V-27.15: 時間未定シフトはエリア未定(空欄)も選べる
  ar.innerHTML = `<option value="">未定</option>` + AREAS().map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
  if (cur) {
    if (!cur.undecided && cur.startMin != null) s.value = fmtBiz(cur.startMin);
    if (!cur.undecided && cur.endMin != null) e.value = fmtBiz(cur.endMin);
    ar.value = AREAS().includes(cur.area) ? cur.area : "";
  } else if (AREAS().length) ar.value = AREAS()[0];
  [s, e].forEach(inp => inp.addEventListener("blur", () => {
    const v = parseBizTime(inp.value);
    if (inp.value.trim() !== "") inp.value = v == null ? inp.value : fmtBiz(v);
  }));
  const del = document.createElement("button");
  del.className = "x-del";
  del.textContent = "×";
  del.addEventListener("click", () => {
    wrap.remove();
    attRefreshEmpty();
    renderAttSuggestions(); // 候補に戻す
  });
  tr.append(nm, s, e, ar, del);
  const sns = document.createElement("input"); // ★M-V13.5: SNS表示補足(この日の出勤データにのみ紐づく・翌日には残らない)
  sns.className = "att-sns";
  sns.placeholder = "SNS表示補足(最短取得コピー用・任意・例: 23:00まで)";
  if (cur && cur.snsSuffix) sns.value = cur.snsSuffix;
  wrap.append(tr, sns);
  body.appendChild(wrap);
  attRefreshEmpty();
  if (focusStart) s.focus();
}
function renderAttSuggestions() {
  const q = document.getElementById("attSearch").value.trim();
  const sug = document.getElementById("attSug");
  if (q === "") { sug.classList.remove("show"); sug.innerHTML = ""; return; }
  const added = attAddedIds();
  const hits = state.therapists
    .filter(t => !added.has(t.id) && therapistMatches(t.name, q))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase(), "ja"))
    .slice(0, 8);
  sug.innerHTML = "";
  for (const t of hits) {
    const b = document.createElement("button");
    b.textContent = t.name;
    b.addEventListener("click", () => {
      attAddRow(t, null, true);
      document.getElementById("attSearch").value = "";
      renderAttSuggestions();
    });
    sug.appendChild(b);
  }
  // 完全一致が無ければ新規登録を提示(未追加の同名がいない場合)
  const exact = state.therapists.some(t => t.name === q);
  if (!exact) {
    const b = document.createElement("button");
    b.className = "new";
    b.textContent = `＋「${q}」を新規登録して追加`;
    b.addEventListener("click", () => {
      const t = {
        id: nextTherapistId(), name: q, nominationFee: normalizeNominationFees(CFG && CFG.nominationFees)[0], maxCourse: 120,
        caution: "", interval: "20", memo: ""
      };
      state.therapists.push(t);
      saveTherapists(state.therapists);
      attAddRow(t, null, true);
      document.getElementById("attSearch").value = "";
      renderAttSuggestions();
      toast(`${q} を登録しました`);
    });
    sug.appendChild(b);
  }
  sug.classList.toggle("show", sug.children.length > 0);
}
document.getElementById("attSearch").addEventListener("input", renderAttSuggestions);

function openAttendance() {
  document.getElementById("attSearch").value = "";
  document.getElementById("attSug").classList.remove("show");
  const body = document.getElementById("attRows");
  body.innerHTML = "";
  for (const cur of state.attendance) {
    const t = state.therapists.find(x => x.id === cur.therapistId);
    if (t) attAddRow(t, cur, false);
  }
  attRefreshEmpty();
  openSheet(attSheet);
}
document.getElementById("attSave").addEventListener("click", () => {
  const out = [];
  const errs = [];
  for (const wrap of document.querySelectorAll("#attRows .att-entry")) {
    const tid = Number(wrap.dataset.tid);
    const tr = wrap.querySelector(".att-row");
    const [, s, e, ar] = tr.children;
    const snsSuffix = wrap.querySelector(".att-sns").value.trim(); // ★M-V13.5
    const sv = parseBizTime(s.value), ev = parseBizTime(e.value);
    const t = state.therapists.find(x => x.id === tid);
    const nm = t ? t.name : "?";
    // ★V-27.15: 出勤・終了とも空欄なら時間未定シフトとして保存する
    if (s.value.trim() === "" && e.value.trim() === "") {
      out.push({ therapistId: tid, startMin: null, endMin: null, area: ar.value, snsSuffix, undecided: true });
      continue;
    }
    if (sv == null || ev == null) { errs.push(`${nm}: 出勤・終了時刻を入力してください(例: 1200 / 2630)。時間未定の場合は両方空欄にしてください`); continue; }
    out.push({ therapistId: tid, startMin: sv, endMin: ev, area: ar.value, snsSuffix });
  }
  if (errs.length) { alert(errs.join("\n")); return; }
  state.attendance = out;
  saveAttendance(state.dateKey, out);
  closeSheets();
  render();
});

/* ================= 最短取得 ================= */
const shortSheet = document.getElementById("shortSheet");
let shortestArea = "全"; // 最短取得のエリアフィルタ
// ★V-28.5: 最短取得の通常/総当切り替え(最終変更を端末に保存)とType A/B切り替え(開くたびType B)
let shortestMode = LS.get("este.shortestMode", "normal") === "souatari" ? "souatari" : "normal";
let shortestType = "B";
function syncShortSegs() {
  document.querySelectorAll("#shortMode button").forEach(b =>
    b.classList.toggle("on", b.dataset.v === shortestMode));
  document.querySelectorAll("#shortType button").forEach(b =>
    b.classList.toggle("on", b.dataset.v === shortestType));
}
document.getElementById("shortMode").addEventListener("click", e => {
  const btn = e.target.closest("button");
  if (!btn) return;
  shortestMode = btn.dataset.v === "souatari" ? "souatari" : "normal";
  LS.set("este.shortestMode", shortestMode);
  syncShortSegs();
  renderShortest();
});
document.getElementById("shortType").addEventListener("click", e => {
  const btn = e.target.closest("button");
  if (!btn) return;
  shortestType = btn.dataset.v === "A" ? "A" : "B";
  syncShortSegs();
});
let slotArea = "全";     // 空枠検索のエリアフィルタ
function buildAreaSeg(containerId, current) {
  const el = document.getElementById(containerId);
  el.innerHTML = ["全", ...AREAS()].map(v =>
    `<button data-v="${esc(v)}"${v === current ? ' class="on"' : ""}>${esc(v)}</button>`).join("");
}
document.getElementById("shortArea").addEventListener("click", e => {
  const btn = e.target.closest("button");
  if (!btn) return;
  shortestArea = btn.dataset.v;
  document.querySelectorAll("#shortArea button").forEach(b =>
    b.classList.toggle("on", b.dataset.v === shortestArea));
  renderShortest();
});
document.getElementById("slotArea").addEventListener("click", e => {
  const btn = e.target.closest("button");
  if (!btn) return;
  slotArea = btn.dataset.v;
  document.querySelectorAll("#slotArea button").forEach(b =>
    b.classList.toggle("on", b.dataset.v === slotArea));
  // 検索結果が出ていれば再検索
  if (document.querySelector("#slotResult table")) runSlotSearch();
});
document.getElementById("btnShortest").addEventListener("click", () => {
  // ★V-26.1: 深夜帯の前営業日への自動補正を廃止。0時以降は翌営業日がカレンダー上の
  // 今日と一致するため、翌日を見ていても当日に飛ばされる誤作動があった。
  // 表示中の日付は利用者が選んだものとして、そのまま最短を計算する。
  state.shortestBaseMin = defaultBaseMin(state.dateKey, new Date(), CFG.calc.roundTo);
  document.getElementById("baseTime").value = fmtBiz(state.shortestBaseMin);
  shortestArea = "全";
  buildAreaSeg("shortArea", "全");
  shortestType = "B"; // ★V-28.5: Typeは開くたびType Bデフォルト(通常/総当は保存値を保持)
  syncShortSegs();
  renderShortest();
  openSheet(shortSheet);
});
document.getElementById("baseNow").addEventListener("click", () => {
  state.shortestBaseMin = defaultBaseMin(state.dateKey, new Date(), CFG.calc.roundTo);
  document.getElementById("baseTime").value = fmtBiz(state.shortestBaseMin);
  renderShortest();
});
document.getElementById("baseRecalc").addEventListener("click", recalcBase);
document.getElementById("baseTime").addEventListener("blur", recalcBase);
function recalcBase() {
  const v = parseBizTime(document.getElementById("baseTime").value);
  if (v == null) { document.getElementById("baseTime").value = fmtBiz(state.shortestBaseMin); return; }
  state.shortestBaseMin = Math.floor(v / CFG.calc.roundTo) * CFG.calc.roundTo;
  document.getElementById("baseTime").value = fmtBiz(state.shortestBaseMin);
  renderShortest();
}

function computeCandidates(baseMin) {
  const out = [];
  for (const { t, a } of presentTherapists()) {
    if (a.undecided) continue; // ★V-27.15: 時間未定シフトは最短取得・SNSに出さない
    const interval = IV(t);
    const blocks = state.reservations.filter(r => r.therapistId === t.id)
      .map(r => ({ s: r.start, e: r.end, hold: false }));
    const set = state.holdCells[t.id];
    if (set && set.size) blocks.push(...holdCellsToRanges(set).map(rg => ({ ...rg, hold: true })));
    const f = tryFindEarliestSlot(a, blocks, baseMin, interval, CFG.calc.prep);
    out.push({
      therapistId: t.id, name: t.name, cap: t.maxCourse ?? 120,
      startMin: f.found ? f.startMin : null,
      maxMinutes: (f.found && f.maxCourse >= 60) ? f.maxCourse : 0
    });
  }
  return out.sort((x, y) => (x.maxMinutes <= 0 ? 1 : 0) - (y.maxMinutes <= 0 ? 1 : 0) || (x.startMin ?? 1e9) - (y.startMin ?? 1e9));
}

// ★V-28: 最短コピーの名前と時間の間の全角空白数(店方針で日により変わるため画面で都度調整、端末に保持)
function snsGap() {
  const v = Number(LS.get("este.snsGap", 1));
  return Number.isFinite(v) ? Math.min(5, Math.max(0, Math.trunc(v))) : 1;
}
function setSnsGap(v) {
  LS.set("este.snsGap", Math.min(5, Math.max(0, v)));
  document.getElementById("snsGapVal").textContent = String(snsGap());
  renderShortest();
}
document.getElementById("snsGapMinus").addEventListener("click", () => setSnsGap(snsGap() - 1));
document.getElementById("snsGapPlus").addEventListener("click", () => setSnsGap(snsGap() + 1));

// ★V-28.5: 総当モード。空き枠総検索と同じ計算で表示中日付の全出勤者の空き枠を出す(基準時刻は使わない)
// ★V-28.6: エリアで分けず最初の空き枠開始が早い順に並べる(コピー文も同じ順)
function renderSouatari() {
  const thresholdMin = CFG.freeSlotEndThresholdHours * 60;
  const snsSuffixOf = new Map(state.attendance.map(a => [a.therapistId, (a.snsSuffix || "").trim()]));
  const collected = [];
  for (const { t, a } of presentTherapists()) {
    if (a.undecided || a.startMin == null || a.endMin == null) continue;
    if (shortestArea !== "全" && a.area !== shortestArea) continue;
    const res = state.reservations.filter(r => r.therapistId === t.id);
    const slots = computeFreeSlots(a, res, IV(t));
    if (slots.length) collected.push({ therapistId: t.id, area: a.area || "", name: t.name, slots });
  }
  const rows = sortSouatariRows(collected);
  document.getElementById("candHead").innerHTML =
    "<th>セラピスト</th><th colspan=\"2\">空き時間帯</th><th>補足</th>";
  const tb = document.getElementById("candBody");
  tb.innerHTML = "";
  for (const r of rows) {
    const tr = document.createElement("tr");
    tr.className = "ok";
    tr.innerHTML = `<td>${esc(r.name)}</td><td colspan="2">${esc(r.slots.map(sl => formatFreeSlot(sl, thresholdMin)).join("／"))}</td><td></td>`;
    tr.addEventListener("click", () => {
      closeSheets();
      openReservationForm(null, { therapistId: r.therapistId, startMin: r.slots[0].s, lockTherapist: true, resType: shortestType });
    });
    const cur = snsSuffixOf.get(r.therapistId) || "";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cand-sns-btn" + (cur ? " set" : "");
    btn.textContent = cur || "＋補足";
    btn.addEventListener("click", ev => {
      ev.stopPropagation();
      const v = prompt(`${r.name} さんの補足(SNSコピーの「〜」の直後に付く文言・今日のみ有効)`, cur);
      if (v === null) return;
      const idx = state.attendance.findIndex(a => a.therapistId === r.therapistId);
      if (idx < 0) return;
      state.attendance[idx] = { ...state.attendance[idx], snsSuffix: v.trim() };
      saveAttendance(state.dateKey, state.attendance);
      renderShortest();
    });
    tr.children[2].appendChild(btn);
    tb.appendChild(tr);
  }
  document.getElementById("snsText").value = rows.length
    ? buildFreeSlotsText(state.dateKey, rows, thresholdMin, snsGap()) : "";
}

function renderShortest() {
  const souatari = shortestMode === "souatari";
  document.querySelector("#shortSheet .base-row").style.display = souatari ? "none" : "";
  // ★V-28.9: 名前と時間の空白調整は通常/総当で共通仕様のため、総当でも表示する
  document.getElementById("snsGapVal").textContent = String(snsGap());
  document.getElementById("snsFormat").style.display = souatari ? "none" : "";
  if (souatari) { renderSouatari(); return; }
  document.getElementById("candHead").innerHTML =
    "<th>セラピスト</th><th>最短開始</th><th>最大コース</th><th>補足</th>";
  const base = state.shortestBaseMin;
  // エリアフィルタ: 出勤登録のエリアで絞り込み(「全」は全員)
  const areaOf = new Map(state.attendance.map(a => [a.therapistId, a.area]));
  const cands = computeCandidates(base)
    .filter(c => c.maxMinutes === 0 || c.startMin >= base)
    .filter(c => shortestArea === "全" || areaOf.get(c.therapistId) === shortestArea);
  const snsSuffixOf = new Map(state.attendance.map(a => [a.therapistId, (a.snsSuffix || "").trim()])); // ★M-V13.5: この日の出勤データから(翌日には残らない)
  const tb = document.getElementById("candBody");
  tb.innerHTML = "";
  for (const c of cands) {
    const tr = document.createElement("tr");
    tr.className = c.maxMinutes > 0 ? "ok" : "ng";
    tr.innerHTML = `<td>${esc(c.name)}</td><td>${c.maxMinutes > 0 ? fmtBiz(c.startMin) : "—"}</td><td>${c.maxMinutes > 0 ? maxText(c.maxMinutes, c.cap) : "本日受付終了"}</td><td></td>`;
    if (c.maxMinutes > 0) {
      tr.addEventListener("click", () => {
        closeSheets();
        openReservationForm(null, { therapistId: c.therapistId, startMin: c.startMin, lockTherapist: true, resType: shortestType });
      });
      // ★M-V13.5: 最短取得の画面からSNS表示補足を直接編集(出勤登録を開かずに済む・当日のみ有効)
      const cur = snsSuffixOf.get(c.therapistId) || "";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cand-sns-btn" + (cur ? " set" : "");
      btn.textContent = cur || "＋補足";
      btn.addEventListener("click", ev => {
        ev.stopPropagation();
        const v = prompt(`${c.name} さんの補足(SNSコピーの「〜」の直後に付く文言・今日のみ有効)`, cur);
        if (v === null) return;
        const idx = state.attendance.findIndex(a => a.therapistId === c.therapistId);
        if (idx < 0) return; // 出勤データが無い(通常は起こらない)
        state.attendance[idx] = { ...state.attendance[idx], snsSuffix: v.trim() };
        saveAttendance(state.dateKey, state.attendance);
        renderShortest();
      });
      tr.children[3].appendChild(btn);
    }
    tb.appendChild(tr);
  }
  // SNSテキスト(★V-27.7: スペースは全角のみ、文字は従来通り。ヘッダー・補足・フッターも同じ)
  // ★V-27.8: コピーに出る一番長い名前に合わせて全行の時刻位置を揃える
  // ★V-27.10: 幅は最短画面に出ている出勤者(受付終了含む)の最長名に合わせ、区切りは全角スペース1つ
  const fm = loadSnsFormat();
  const lines = [];
  const snsNames = new Map(cands.filter(c => c.maxMinutes > 0).map(c => [c.therapistId, sanName(c.name)]));
  const nameWidth = snsNameWidth(cands.map(c => sanName(c.name)));
  if (fm.header && fm.header.trim()) { lines.push(toFullWidthSpaces(fm.header)); lines.push(""); }
  for (const c of cands) {
    if (c.maxMinutes <= 0) continue;
    const suffix = snsSuffixOf.get(c.therapistId) || ""; // ★M-V13.5: セラピスト別「〜」の後の固定文言(当日のみ)
    lines.push(`${padNameFullWidthSpaces(snsNames.get(c.therapistId), nameWidth)}${"　".repeat(snsGap())}${fmtNormal(c.startMin)}〜${toFullWidthSpaces(suffix)}`);
  }
  if (fm.footer && fm.footer.trim()) { lines.push(""); lines.push(toFullWidthSpaces(fm.footer)); }
  document.getElementById("snsText").value = lines.join("\n");
}
// ★V-24: アプリがバックグラウンドから戻った時、最短取得を開いたままなら基準時刻を現在時刻に取り直す
//  - 今日の営業日を表示している時だけ動作(別の日付を見ている時は何もしない)
//  - 基準時刻を手入力していても上書きする(仕様)
function refreshShortestOnResume() {
  if (!shortSheet.classList.contains("open")) return;
  const now = new Date();
  if (state.dateKey !== getBusinessDate(now)) return;
  state.shortestBaseMin = defaultBaseMin(state.dateKey, now, CFG.calc.roundTo);
  document.getElementById("baseTime").value = fmtBiz(state.shortestBaseMin);
  renderShortest();
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refreshShortestOnResume();
});
window.addEventListener("pageshow", e => { if (e.persisted) refreshShortestOnResume(); });
document.getElementById("snsCopy").addEventListener("click", async () => {
  const txt = document.getElementById("snsText").value;
  try { await navigator.clipboard.writeText(txt); toast("コピーしました"); }
  catch {
    const ta = document.getElementById("snsText");
    ta.focus(); ta.select();
    document.execCommand && document.execCommand("copy");
    toast("コピーしました");
  }
});
document.getElementById("snsFormat").addEventListener("click", () => {
  const fm = loadSnsFormat();
  const h = prompt("ヘッダー(冒頭に付ける文)", fm.header ?? "");
  if (h === null) return;
  const f = prompt("フッター(末尾に付ける文)", fm.footer ?? "");
  if (f === null) return;
  saveSnsFormat({ header: h, footer: f });
  renderShortest();
});

/* ================= 空枠検索 ================= */
const slotSheet = document.getElementById("slotSheet");
document.getElementById("btnSlotSearch").addEventListener("click", () => {
  const present = presentTherapists();
  if (present.length === 0) { alert("先に出勤登録をしてください。"); return; }
  document.getElementById("slotTime").value = "";
  slotMode = "first";
  slotArea = "全";
  buildAreaSeg("slotArea", "全");
  document.getElementById("slotResult").innerHTML =
    `<div class="sq-empty">時刻とコースを指定して「検索」を押してください。<br>時刻が空白の場合は現在からの最短を検索します。</div>`;
  openSheet(slotSheet);
});
let slotMode = "first"; // first=最短 / last=ラスト枠
document.getElementById("slotRun").addEventListener("click", () => { slotMode = "first"; runSlotSearch(); });
document.getElementById("slotLast").addEventListener("click", () => { slotMode = "last"; runSlotSearch(); });
document.getElementById("slotTime").addEventListener("blur", () => {
  const el = document.getElementById("slotTime");
  if (el.value.trim() === "") return;
  const v = parseBizTime(el.value);
  if (v != null) el.value = fmtBiz(v);
});
function runSlotSearch() {
  const timeRaw = document.getElementById("slotTime").value.trim();
  let baseMin;
  if (timeRaw === "") {
    baseMin = defaultBaseMin(state.dateKey, new Date(), CFG.calc.roundTo);
  } else {
    const v = parseBizTime(timeRaw);
    if (v == null) { alert("時刻は4桁の数字で入力してください。例: 2130 / 空白=現在から"); return; }
    baseMin = Math.floor(v / CFG.calc.roundTo) * CFG.calc.roundTo;
    document.getElementById("slotTime").value = fmtBiz(baseMin);
  }
  const course = Number(document.getElementById("slotCourse").value);

  const rows = [];
  for (const { t, a } of presentTherapists()) {
    if (a.undecided) continue; // ★V-27.15: 時間未定シフトは空枠検索に出さない
    if (slotArea !== "全" && a.area !== slotArea) continue; // エリアフィルタ
    const interval = IV(t);
    const blocks = state.reservations.filter(r => r.therapistId === t.id)
      .map(r => ({ s: r.start, e: r.end, hold: false }));
    const set = state.holdCells[t.id];
    if (set && set.size) blocks.push(...holdCellsToRanges(set).map(rg => ({ ...rg, hold: true })));
    const f = slotMode === "last"
      ? findLastSlotForCourse(a, blocks, baseMin, interval, course, SEARCH_COURSES, CFG.calc.prep)
      : findSlotForCourse(a, blocks, baseMin, interval, course, SEARCH_COURSES, CFG.calc.prep);
    rows.push({
      therapistId: t.id, name: t.name, cap: t.maxCourse ?? 120,
      startMin: f.found ? f.startMin : null,
      maxCourse: f.found ? f.maxCourse : 0,
      ok: f.found && (f.found ? f.startMin >= baseMin : false)
    });
  }
  if (slotMode === "last") {
    rows.sort((x, y) => (x.ok ? 0 : 1) - (y.ok ? 0 : 1) || (y.startMin ?? -1) - (x.startMin ?? -1));
  } else {
    rows.sort((x, y) => (x.ok ? 0 : 1) - (y.ok ? 0 : 1) || (x.startMin ?? 1e9) - (y.startMin ?? 1e9));
  }

  const el = document.getElementById("slotResult");
  el.innerHTML = "";
  const table = document.createElement("table");
  const headLabel = slotMode === "last" ? "ラスト開始" : "最短開始";
  table.innerHTML = `<thead><tr><th>セラピスト</th><th>${headLabel}</th><th>最大対応コース</th></tr></thead>`;
  const tb = document.createElement("tbody");
  for (const r of rows) {
    const tr = document.createElement("tr");
    tr.className = r.ok ? "ok" : "ng";
    const capMark = (r.ok && course > r.cap) ? " ⚠上限超" : "";
    tr.innerHTML = `<td>${esc(r.name)}${capMark ? `<br><small style="color:#c00000">${capMark.trim()}</small>` : ""}</td>` +
      `<td>${r.ok ? fmtBiz(r.startMin) : "—"}</td>` +
      `<td>${r.ok ? maxTextEx(r.maxCourse, r.cap, SEARCH_COURSES) : "対応不可"}</td>`;
    if (r.ok) {
      tr.addEventListener("click", () => {
        closeSheets();
        // 予約データのコースは最大120。140以上は「120+延長」に変換して入力済みにする
        const courseVal = Math.min(course, 120);
        const extVal = Math.max(0, course - 120);
        openReservationForm(null, {
          therapistId: r.therapistId, startMin: r.startMin,
          lockTherapist: true, presetCourse: courseVal, presetExt: extVal
        });
      });
    }
    tb.appendChild(tr);
  }
  table.appendChild(tb);
  el.appendChild(table);
}

/* ================= 翌日準備(★V-28・マスター台のみ) ================= */
// ★V-28.6: 翌日準備からは「予約入力」「空き枠総検索」を削除し、シフト読み込みのみ残す
// (予約は事前予約ボタン/最短取得から、空き枠は最短取得の総当モードで見る)
document.getElementById("openNextDayPrep").addEventListener("click", () => {
  if (state.role !== "master") return;
  document.getElementById("nextDayDateLabel").textContent = fmtQueueDate(nextDayTargetKey(new Date()));
  closeSheets();
  openSheet(document.getElementById("nextDaySheet"));
});
// シフト受け口から対象日分を取得する。戻り: {data} / {error:"notfound"|"auth"|"http"|"network"|"config", status?}
async function fetchShiftData(targetDate) {
  const url = (CFG.shiftReceiver.url || "").replace(/\/+$/, "");
  const token = CFG.shiftReceiver.token || "";
  if (!url || !token) return { error: "config" };
  let res;
  try {
    res = await fetch(`${url}/shift?date=${encodeURIComponent(targetDate)}`, {
      headers: { "Authorization": "Bearer " + token }, cache: "no-store"
    });
  } catch (e) {
    return { error: "network" };
  }
  if (res.status === 404) return { error: "notfound" };
  if (res.status === 401 || res.status === 403) return { error: "auth" };
  if (!res.ok) return { error: "http", status: res.status };
  try {
    return { data: await res.json() };
  } catch (e) {
    return { error: "network" };
  }
}
// 取得分を対象日の出勤へ丸ごと置き換える(HP正)。確認ダイアログは呼び出し側。
// 戻り: {ok:true, count, unmatched, invalid} / {ok:false, reason}
async function applyShiftData(targetDate, data) {
  const items = Array.isArray(data && data.items) ? data.items : [];
  const { matched, unmatched, invalid } = matchShiftItems(items, state.therapists);
  if (matched.length === 0) return { ok: false, reason: "nomatch", unmatched, invalid };
  // 置き換え前にサーバー分をマージし、既存の補足を引き継ぐ
  const target = await fetchTargetDateData(targetDate);
  const prevById = new Map(target.attendance.map(a => [a.therapistId, a]));
  const next = matched.map(m => ({
    therapistId: m.therapistId, startMin: m.startMin, endMin: m.endMin,
    area: m.area, snsSuffix: (prevById.get(m.therapistId) || {}).snsSuffix || ""
  }));
  saveAttendance(targetDate, next);
  if (targetDate === state.dateKey) state.attendance = next;
  // ★V-28.6: 反映済み取得分を記録し、自動反映で同じ取得分を繰り返し反映しない
  if (data.fetchedAt) LS.set("este.shiftAutoApplied", { date: targetDate, fetchedAt: data.fetchedAt });
  render();
  return { ok: true, count: next.length, unmatched, invalid };
}
// シフト読み込み(手動): 受け口から取得→名前照合→確認→対象日の出勤を丸ごと置き換え(HP正)
document.getElementById("btnShiftLoad").addEventListener("click", async () => {
  const targetDate = nextDayTargetKey(new Date());
  const fetched = await fetchShiftData(targetDate);
  if (fetched.error === "config") { alert("設定の「翌日準備」でシフト受け口URLとトークンを入力してください。"); return; }
  if (fetched.error === "notfound") { alert(`${fmtQueueDate(targetDate)} のシフトはまだ受け口に届いていません。`); return; }
  if (fetched.error === "auth") { alert("シフト受け口の認証エラーです。設定のトークンを確認してください。"); return; }
  if (fetched.error === "http") { alert(`シフト取得に失敗しました（HTTP ${fetched.status}）。既存のシフトは変更していません。`); return; }
  if (fetched.error) { alert("シフト取得に失敗しました（通信エラー）。既存のシフトは変更していません。"); return; }
  const data = fetched.data;
  if (!data || data.date !== targetDate) {
    alert("受け口のシフトの日付が対象日と一致しないため、取り込みませんでした。");
    return;
  }
  const items = Array.isArray(data.items) ? data.items : [];
  if (items.length === 0) { alert("受け口のシフトが0件のため、取り込みませんでした。"); return; }
  const { matched, unmatched, invalid } = matchShiftItems(items, state.therapists);
  if (matched.length === 0) {
    alert("取り込めるシフトがありませんでした（名前が一致しません）。既存のシフトは変更していません。");
    return;
  }
  // 消える人の予約有無も確認する
  const target = await fetchTargetDateData(targetDate);
  const matchedIds = new Set(matched.map(m => m.therapistId));
  const removedWithRes = target.attendance
    .filter(a => !matchedIds.has(a.therapistId)
      && target.reservations.some(r => r.therapistId === a.therapistId))
    .map(a => { const t = state.therapists.find(x => x.id === a.therapistId); return t ? t.name : String(a.therapistId); });
  const lines = [`${fmtQueueDate(targetDate)} のシフト ${matched.length}件を読み込み、既存の出勤を丸ごと置き換えます。`];
  if (data.fetchedAt) lines.push(`取得日時: ${data.fetchedAt}`);
  if (unmatched.length) lines.push(`\n未登録のため取り込まない名前:\n${unmatched.map(n => `・${n}`).join("\n")}`);
  if (invalid.length) lines.push(`\n時刻が読めない・重複のため取り込まない名前:\n${invalid.map(n => `・${n}`).join("\n")}`);
  if (removedWithRes.length) lines.push(`\n⚠ 予約が残っているのにシフトが消える人:\n${removedWithRes.map(n => `・${n}`).join("\n")}\n（予約自体は消えません）`);
  lines.push("\n実行しますか？");
  if (!confirm(lines.join("\n"))) return;
  const applied = await applyShiftData(targetDate, data);
  if (!applied.ok) {
    alert("取り込めるシフトがありませんでした（名前が一致しません）。既存のシフトは変更していません。");
    return;
  }
  closeSheets();
  toast(`シフトを${applied.count}件読み込みました（${fmtQueueDate(targetDate)}）`);
});
/* ★V-28.6: シフト自動反映(マスター台のみ)。
 * アプリを開いた時・前面に戻った時・営業日が変わった時に受け口を確認し、
 * 対象日(営業日の翌日)の新しい取得分(fetchedAtが前回反映時より新しい)があれば
 * 確認なしで反映してトーストで知らせる。取得失敗・0件・未登録名だけの場合は
 * 何もしない(既存シフトを壊さない)。同じ取得分は繰り返し反映しない。 */
let shiftAutoBusy = false;
let shiftAutoLastCheckAt = 0;
let shiftAutoLastTarget = "";
async function maybeAutoLoadShift() {
  if (state.role !== "master" || shiftAutoBusy) return;
  const targetDate = nextDayTargetKey(new Date());
  shiftAutoBusy = true;
  shiftAutoLastCheckAt = Date.now();
  shiftAutoLastTarget = targetDate;
  try {
    const fetched = await fetchShiftData(targetDate);
    if (fetched.error || !fetched.data) return; // 未着・通信エラー等は静かに見送る
    const applied = LS.get("este.shiftAutoApplied", null);
    if (!shouldAutoApplyShift(fetched.data, targetDate, applied)) return;
    const result = await applyShiftData(targetDate, fetched.data);
    if (!result.ok) return; // 未登録名だけ等。反映済み記録は付けず、次回また確認する
    const excluded = [];
    if (result.unmatched.length) excluded.push(`未登録${result.unmatched.length}名を除外`);
    if (result.invalid.length) excluded.push(`時刻不正・重複${result.invalid.length}名を除外`);
    toast(`翌日シフトを自動反映しました（${fmtQueueDate(targetDate)}・${result.count}件${excluded.length ? "／" + excluded.join("・") : ""}）`);
  } catch (e) {
    console.warn("シフト自動反映に失敗(既存シフトは変更なし):", e);
  } finally {
    shiftAutoBusy = false;
  }
}
// 1分ごとの定期確認: 対象日が変わった時(営業日切替)と、最後の確認から10分経った時だけ受け口を見る
function shiftAutoTick() {
  if (state.role !== "master") return;
  const targetDate = nextDayTargetKey(new Date());
  if (targetDate !== shiftAutoLastTarget || Date.now() - shiftAutoLastCheckAt >= 10 * 60 * 1000) {
    maybeAutoLoadShift();
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") maybeAutoLoadShift();
});
window.addEventListener("pageshow", () => maybeAutoLoadShift());

/* ================= 予約入力フォーム ================= */
const formPage = document.getElementById("formPage");
let formCtx = null; // {editId, therapistLocked}

function openReservationForm(editId, seed) {
  const r = editId ? state.reservations.find(x => x.id === editId) : null;
  if (editId && !r) { alert("予約が見つかりません。"); return; }
  // ★V-28.5: 事前予約フォーム(選択式)は新規追加と表示日と違う日の編集のみ。
  // 当日のタイムテーブルから開く事前予約は通常レイアウト(手入力)で開く
  const otherDayEdit = !!(r && r.advance && seed && seed.dateKey && seed.dateKey !== state.dateKey);
  const isAdvance = !!((seed && seed.advance) || otherDayEdit);
  const advanceRecord = isAdvance || !!(r && r.advance); // 保存時にadvanceフラグ・受付営業日を保持
  const present = presentTherapists().map(p => p.t);
  if (!isAdvance && !r && present.length === 0) { alert("先に出勤登録をしてください。"); return; }
  if (isAdvance && state.therapists.length === 0) { alert("セラピストが登録されていません。"); return; }
  // ★V-27.17: 事前予約の新規は予約日も未選択(ーーーー)から。編集時はその予約の日付
  const advanceDate = isAdvance ? ((seed && seed.dateKey) || (r ? state.dateKey : "")) : state.dateKey;
  const isNextDay = !!(seed && seed.nextDay); // ★V-28: 翌日準備の予約入力(対象日固定)
  formCtx = { editId: editId || null, advance: isAdvance, advanceRecord, dateKey: advanceDate, nextDay: isNextDay,
    resType: seed && seed.resType === "A" ? "A" : seed && seed.resType === "B" ? "B" : null }; // ★V-28.5: 最短取得のType切り替え

  document.getElementById("formTitle").textContent = isNextDay
    ? "翌日準備 予約入力"
    : isAdvance
      ? (editId ? "事前予約編集" : "事前予約追加")
      : (editId ? "予約編集" : "予約追加");
  // ★V-28: 対象日付を赤文字で表示(翌日準備のみ)
  const nextDayBanner = document.getElementById("fNextDayBanner");
  nextDayBanner.style.display = isNextDay ? "" : "none";
  nextDayBanner.textContent = isNextDay && advanceDate ? `${fmtQueueDate(advanceDate)} の予約` : "";
  document.getElementById("fSave").textContent = editId ? "更新" : "登録";
  // 事前予約専用UIの出し分け
  document.getElementById("fAdvanceDateRow").style.display = isAdvance ? "" : "none";
  document.getElementById("fTherapistSearchRow").style.display = (isAdvance && !isNextDay) ? "" : "none";
  const dateInp = document.getElementById("fAdvanceDate");
  dateInp.dataset.date = advanceDate || "";
  dateInp.value = advanceDate ? advanceDate.replace(/-/g, "/") : "ーーーー";
  dateInp.disabled = !!editId || isNextDay; // 日付変更は削除→再登録で対応(移動処理を持たない)。翌日準備は対象日固定
  const datePicker = document.getElementById("fAdvanceDatePicker");
  datePicker.value = advanceDate || "";
  datePicker.disabled = !!editId || isNextDay;
  document.getElementById("fTherapistSearch").value = "";
  document.getElementById("fSendCRow").style.display = isAdvance ? "none" : "";
  document.getElementById("fSendTLabel").textContent = isAdvance ? "メモ貼り付け 済" : "女性送信 済";
  document.getElementById("fCopyTherapist").textContent = "セラピスト送信文コピー";
  document.getElementById("fCopyCustomer").style.display = isAdvance ? "none" : "";
  document.getElementById("fCopyMemo").style.display = isAdvance ? "" : "none";
  const selT = document.getElementById("fTherapist");
  let opts = isNextDay && seed && Array.isArray(seed.attendanceIds)
    ? seed.attendanceIds.map(id => state.therapists.find(t => t.id === id)).filter(Boolean)
    : isAdvance
      ? state.therapists.slice().sort((a, b) => a.name.localeCompare(b.name, "ja"))
      : present.slice();
  // ★V-27.15: 事前予約の新規は未選択(ーーー)から。検索→候補から選ぶまで確定しない
  const targetTid = r ? r.therapistId
    : (seed && seed.therapistId != null ? seed.therapistId
      : (isAdvance ? null : (opts[0] && opts[0].id)));
  // 編集対象のセラピストが出勤リストに無い場合も選択肢に含める(担当の化け防止)
  if (targetTid != null && !opts.some(t => t.id === targetTid)) {
    const t0 = state.therapists.find(t => t.id === targetTid);
    if (t0) opts = [t0, ...opts];
  }
  selT.innerHTML = (isAdvance ? `<option value="">ーーー</option>` : "")
    + opts.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
  selT.value = targetTid == null ? "" : String(targetTid);
  selT.disabled = !!(seed && seed.lockTherapist);

  document.getElementById("fStart").value = r ? fmtBiz(r.start)
    : (seed && seed.startMin != null ? fmtBiz(seed.startMin) : "");
  // ★V-27.17: 事前予約の開始時間は「○時 ○分」の選択式(分は5分刻み)
  document.getElementById("fStartTextWrap").style.display = isAdvance ? "none" : "";
  document.getElementById("fStartSelectWrap").style.display = isAdvance ? "" : "none";
  if (isAdvance) {
    const startVal = r ? r.start : (seed && seed.startMin != null ? seed.startMin : null);
    const selH = document.getElementById("fStartHour");
    const selM = document.getElementById("fStartMin");
    selH.innerHTML = `<option value="">ーー</option>`
      + Array.from({ length: 30 }, (_, h) => `<option value="${h}">${h}</option>`).join("");
    const mins = Array.from({ length: 12 }, (_, i) => i * 5);
    if (startVal != null && !mins.includes(startVal % 60)) mins.push(startVal % 60);
    mins.sort((a, b) => a - b);
    selM.innerHTML = `<option value="">ーー</option>`
      + mins.map(m => `<option value="${m}">${String(m).padStart(2, "0")}</option>`).join("");
    selH.value = startVal == null ? "" : String(Math.floor(startVal / 60));
    selM.value = startVal == null ? "" : String(startVal % 60);
  }
  const selC = document.getElementById("fCourse");
  selC.innerHTML = `<option value=""></option>` + COURSES.map(c => `<option value="${c}">${c}</option>`).join("");
  selC.value = r && r.courseMinutes ? String(r.courseMinutes)
    : (seed && seed.presetCourse ? String(seed.presetCourse) : "");
  const selE = document.getElementById("fExt");
  let extOpts = `<option value="0"></option>`;
  for (let m = 20; m <= 200; m += 20) extOpts += `<option value="${m}">${m}</option>`;
  selE.innerHTML = extOpts;
  selE.value = r && r.extensionMinutes ? String(r.extensionMinutes)
    : (seed && seed.presetExt ? String(seed.presetExt) : "0");

  document.getElementById("fCustomer").value = r ? r.customer : "";
  document.getElementById("fPhone").value = r ? r.phoneLast4 : "";
  // 属性・指名・OPの選択肢は設定から生成(編集中の旧値がリストに無い場合も選べるよう追加)
  const attrVals = CFG.attrs.slice();
  if (r && r.customerAttr && !attrVals.includes(r.customerAttr)) attrVals.unshift(r.customerAttr);
  document.getElementById("fAttr").innerHTML =
    `<option value=""></option>` + attrVals.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
  const nomVals = CFG.nomTypes.map(n => n.name);
  if (r && r.nominationType && !nomVals.includes(r.nominationType)) nomVals.unshift(r.nominationType);
  document.getElementById("fNom").innerHTML =
    `<option value=""></option>` + nomVals.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
  const opVals = CFG.options.map(o => o.name);
  if (!opVals.includes("無")) opVals.push("無");
  if (r && r.opFlag && !opVals.includes(r.opFlag)) opVals.unshift(r.opFlag);
  document.getElementById("fOp").innerHTML =
    `<option value=""></option>` + opVals.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
  document.getElementById("fAttr").value = r ? (r.customerAttr || "") : "";
  document.getElementById("fNom").value = r ? (r.nominationType || "") : "";
  setPay(r ? (r.paymentType === "PAYPAY" ? "PAYPAY" : "現金") : "現金");
  const selD = document.getElementById("fDiscount");
  selD.innerHTML = `<option value=""></option>` + loadDiscounts().map(v => `<option value="${v}">${v.toLocaleString()}</option>`).join("");
  selD.value = r && r.discountAmount != null ? String(r.discountAmount) : "";
  document.getElementById("fOp").value = r ? (r.opFlag || "") : "";
  document.getElementById("fMemo").value = r ? (r.memo || "") : "";

  const st = editId ? getSendStatus(editId) : { customer: false, therapist: false };
  document.getElementById("fSendC").checked = st.customer;
  document.getElementById("fSendT").checked = st.therapist;

  document.getElementById("fDelete").style.display = editId ? "block" : "none";
  updateCaution(); recalcForm();
  formPage.classList.add("open");
}
// ★V-27.15: 事前予約ボタン(初期日付は翌営業日)
document.getElementById("btnAdvance").addEventListener("click", () => {
  closeSheets();
  openReservationForm(null, { advance: true }); // 予約日は未選択(ーーーー)から
});
// ★V-27.17: 予約日は「ーーーー」表示の欄をタップしてカレンダーで選ぶ
function getAdvanceDate() {
  return document.getElementById("fAdvanceDate").dataset.date || "";
}
document.getElementById("fAdvanceDate").addEventListener("click", () => {
  const picker = document.getElementById("fAdvanceDatePicker");
  if (document.getElementById("fAdvanceDate").disabled) return;
  if (picker.showPicker) { try { picker.showPicker(); return; } catch { /* フォールバックへ */ } }
  picker.click();
});
document.getElementById("fAdvanceDatePicker").addEventListener("change", e => {
  const v = e.target.value;
  const dateInp = document.getElementById("fAdvanceDate");
  dateInp.dataset.date = v || "";
  dateInp.value = v ? v.replace(/-/g, "/") : "ーーーー";
});
// ★V-27.17: 開始時間の時・分セレクトを隠し入力(fStart)へ反映する
function syncStartSelects() {
  const h = document.getElementById("fStartHour").value;
  const m = document.getElementById("fStartMin").value;
  document.getElementById("fStart").value = (h === "" || m === "")
    ? "" : `${h}:${String(m).padStart(2, "0")}`;
  recalcForm();
}
document.getElementById("fStartHour").addEventListener("change", syncStartSelects);
document.getElementById("fStartMin").addEventListener("change", syncStartSelects);
// ★V-27.15: セラピスト検索(部分一致+あいまい一致で選択肢を絞り込む)
document.getElementById("fTherapistSearch").addEventListener("input", e => {
  if (!formCtx || !formCtx.advance) return;
  const q = e.target.value.trim();
  const selT = document.getElementById("fTherapist");
  const hits = state.therapists
    .filter(t => therapistMatches(t.name, q))
    .sort((a, b) => a.name.localeCompare(b.name, "ja"));
  // ★V-27.15: 検索中は未選択(ーーー)のまま。候補から選んで初めて確定する
  selT.innerHTML = `<option value="">ーーー</option>`
    + hits.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
  selT.value = "";
  updateCaution(); recalcForm();
});
function setPay(v) {
  document.getElementById("payCash").classList.toggle("on", v === "現金");
  document.getElementById("payPaypay").classList.toggle("on", v === "PAYPAY");
  document.getElementById("payCash").dataset.sel = v === "現金" ? "1" : "";
}
document.getElementById("payCash").addEventListener("click", () => { setPay("現金"); recalcForm(); });
document.getElementById("payPaypay").addEventListener("click", () => { setPay("PAYPAY"); recalcForm(); });

function currentPay() { return document.getElementById("payCash").classList.contains("on") ? "現金" : "PAYPAY"; }

function updateCaution() {
  const tid = Number(document.getElementById("fTherapist").value);
  const t = state.therapists.find(x => x.id === tid);
  const el = document.getElementById("fCaution");
  const c = t && t.caution ? t.caution : "";
  el.textContent = c;
  el.style.display = c.trim() ? "block" : "none";
}
function recalcForm() {
  const startMin = parseBizTime(document.getElementById("fStart").value);
  const course = Number(document.getElementById("fCourse").value) || null;
  const ext = Number(document.getElementById("fExt").value) || 0;
  document.getElementById("fEnd").value = (startMin != null && course) ? fmtBiz(calcEnd(startMin, course, ext)) : "";
  const tid = Number(document.getElementById("fTherapist").value);
  const t = state.therapists.find(x => x.id === tid);
  const opSel = document.getElementById("fOp").value;
  const prices = loadPrices();
  let opPrice = 0;
  const opDef = CFG.options.find(o => o.name === opSel);
  if (opDef) opPrice = opDef.price;
  else if (opSel === "有") opPrice = prices.opPrice; // 旧データ互換
  const nomSel = document.getElementById("fNom").value;
  const nomDef = CFG.nomTypes.find(n => n.name === nomSel);
  const applyFee = nomDef ? !!nomDef.fee : nomSel === "本"; // 旧データ互換
  const total = course ? calcTotal(prices, course, ext,
    Number(document.getElementById("fDiscount").value) || 0,
    opPrice, applyFee, t ? t.nominationFee : 0) : null;
  document.getElementById("fTotal").textContent = total != null ? "¥ " + total.toLocaleString() : "—";
}
["fStart", "fCourse", "fExt", "fDiscount", "fOp", "fNom", "fTherapist"].forEach(id =>
  document.getElementById(id).addEventListener("change", () => { recalcForm(); if (id === "fTherapist") updateCaution(); }));
document.getElementById("fStart").addEventListener("blur", () => {
  const v = parseBizTime(document.getElementById("fStart").value);
  document.getElementById("fStart").value = v == null ? "" : fmtBiz(v);
  recalcForm();
});

/* ★M-V12: セラピスト送信文コピー(PC: CopyTherapistMessage と同一仕様) */
async function copyTextToClipboard(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* フォールバックへ */ }
  // 旧iOS等向けフォールバック
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed"; ta.style.left = "-9999px"; ta.style.top = "0";
    ta.setAttribute("readonly", "");
    document.body.appendChild(ta);
    ta.select(); ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}
async function copyFormMessage(memo) {
  if (formCtx && formCtx.advance && !getAdvanceDate()) { alert("予約日を選択してください。"); return; }
  const startMin = parseBizTime(document.getElementById("fStart").value);
  if (startMin == null) { alert("開始時刻を入力してください。例: 0930 / 22:00 / 26:30"); return; }
  const course = Number(document.getElementById("fCourse").value) || null;
  if (!course) { alert("コース分を選択してください。(60/80/100/120)"); return; }
  const ext = Number(document.getElementById("fExt").value) || 0;
  const tid = Number(document.getElementById("fTherapist").value);
  const t = state.therapists.find(x => x.id === tid);
  if (!t) { alert("セラピストを選択してください。"); return; }
  // 指名料の適用判定(recalcForm と同ルール。旧データ互換: 設定に無い「本」は指名料あり)
  const nomSel = document.getElementById("fNom").value;
  const nomDef = CFG.nomTypes.find(n => n.name === nomSel);
  const applyFee = nomDef ? !!nomDef.fee : nomSel === "本";
  const nominationFee = (applyFee && t) ? Math.max(0, t.nominationFee || 0) : 0;
  const inp = {
    start: startMin,
    end: calcEnd(startMin, course, ext),
    courseMinutes: course,
    extensionMinutes: ext,
    customerAttr: document.getElementById("fAttr").value,
    customer: hiraToKata(document.getElementById("fCustomer").value.trim()),
    phoneLast4: document.getElementById("fPhone").value.trim(),
    nominationType: nomSel,
    nominationCopyName: copyNominationName(nomSel, CFG.nomTypes), // ★V-28.9
    therapistName: t ? t.name : "",
    nominationFeeApplied: nominationFee,
    discountAmount: Number(document.getElementById("fDiscount").value) || 0,
    opFlag: document.getElementById("fOp").value,
    memo: document.getElementById("fMemo").value,
    dateKey: formCtx && formCtx.advance ? getAdvanceDate() : state.dateKey
  };
  const isAdvance = !!(formCtx && formCtx.advance);
  const message = memo
    ? buildMemoMessage(inp, loadPrices(), loadSendFormat())
    : (isAdvance
      ? buildAdvanceTherapistMessage(inp, loadPrices(), loadSendFormat())
      : buildTherapistMessage(inp, loadPrices(), loadSendFormat()));
  if (!message) { alert("送信文が空になりました。設定の送信フォーマットを確認してください。"); return; }
  if (await copyTextToClipboard(message)) {
    toast(memo ? "メモ貼り付け用をコピーしました" : "送信文をコピーしました");
  } else {
    // コピー不能環境では文面を表示して手動コピーしてもらう
    alert("クリップボードへのコピーに失敗しました。以下を長押しコピーしてください。\n\n" + message);
  }
}
document.getElementById("fCopyTherapist").addEventListener("click", () => copyFormMessage(false));
document.getElementById("fCopyMemo").addEventListener("click", () => copyFormMessage(true));

// ★V-27.12: 顧客用コピー(予約フォームの入力値から生成)
document.getElementById("fCopyCustomer").addEventListener("click", async () => {
  const startMin = parseBizTime(document.getElementById("fStart").value);
  if (startMin == null) { alert("開始時刻を入力してください。例: 0930 / 22:00 / 26:30"); return; }
  const course = Number(document.getElementById("fCourse").value) || null;
  if (!course) { alert("コース分を選択してください。(60/80/100/120)"); return; }
  const tid = Number(document.getElementById("fTherapist").value);
  const t = state.therapists.find(x => x.id === tid);
  const message = buildCustomerCopy({
    start: startMin,
    courseMinutes: course,
    extensionMinutes: Number(document.getElementById("fExt").value) || 0,
    therapistName: t ? t.name : "",
    discountAmount: Number(document.getElementById("fDiscount").value) || 0
  });
  if (await copyTextToClipboard(message)) {
    toast("顧客用コピーをコピーしました");
  } else {
    alert("クリップボードへのコピーに失敗しました。以下を長押しコピーしてください。\n\n" + message);
  }
});
document.getElementById("fBack").addEventListener("click", () => formPage.classList.remove("open"));

document.getElementById("fDelete").addEventListener("click", () => {
  if (!formCtx.editId) return;
  if (!confirm("この予約を削除しますか？")) return;
  state.reservations = state.reservations.filter(x => x.id !== formCtx.editId);
  saveReservations(state.dateKey, state.reservations);
  dequeueSend(formCtx.editId);
  refreshSendBadge();
  formPage.classList.remove("open");
  render();
});

// ★V-27.3: 顧客名は入力欄から離れた時点でカタカナに変換して見せる(保存時にも変換する)
document.getElementById("fCustomer").addEventListener("blur", e => {
  e.target.value = hiraToKata(e.target.value.trim());
});
// ★V-27.15: 事前予約の対象日データを、保存前にサーバー分とマージして取得する
// (他端末が入れた同日の予約・シフトを、端末内の古い一覧で上書きしないため)
async function fetchTargetDateData(date) {
  let reservations = loadReservations(date);
  let attendance = loadAttendance(date);
  if (!FB) return { reservations, attendance };
  try {
    const F = FB.F;
    const [resSnap, attSnap] = await Promise.all([
      F.getDocs(F.query(F.collection(FB.db, "reservations"), F.where("date", "==", date))),
      F.getDocs(F.query(F.collection(FB.db, "attendance"), F.where("date", "==", date)))
    ]);
    const serverRes = [], resIds = new Set(), resDeleted = new Set();
    resSnap.forEach(ds => {
      const d = ds.data();
      resIds.add(ds.id);
      if (d.deleted) { resDeleted.add(ds.id); return; }
      serverRes.push(fbStripResDoc(d));
    });
    reservations = [...serverRes, ...reservations.filter(r => !resIds.has(r.id) && !resDeleted.has(r.id))];
    const serverAtt = [], attIds = new Set(), attDeleted = new Set();
    attSnap.forEach(ds => {
      const d = ds.data();
      attIds.add(d.therapistId);
      if (d.deleted) { attDeleted.add(d.therapistId); return; }
      serverAtt.push({ therapistId: d.therapistId, startMin: d.startMin ?? null, endMin: d.endMin ?? null, area: d.area || "", snsSuffix: d.snsSuffix || "", ...(d.undecided && d.startMin == null ? { undecided: true } : {}) });
    });
    attendance = [...serverAtt, ...attendance.filter(a => !attIds.has(a.therapistId) && !attDeleted.has(a.therapistId))];
    LS.set(K.reservations(date), reservations);
    LS.set(K.attendance(date), attendance);
  } catch (e) {
    console.warn("対象日のデータ取得に失敗(端末内データで継続):", e);
  }
  return { reservations, attendance };
}
document.getElementById("fSave").addEventListener("click", async () => {
  const tid = Number(document.getElementById("fTherapist").value);
  if (!tid || !state.therapists.some(x => x.id === tid)) { alert("セラピストを選択してください。"); return; }
  const isAdvance = !!(formCtx && formCtx.advance);
  const targetDate = isAdvance ? getAdvanceDate() : state.dateKey;
  if (isAdvance && !targetDate) { alert("予約日を選択してください。"); return; }
  if (isAdvance && targetDate < getBusinessDate(new Date())) {
    if (!confirm("予約日が過去になっています。このまま登録しますか？")) return;
  }
  const startMin = parseBizTime(document.getElementById("fStart").value);
  if (startMin == null) { alert("開始時刻を入力してください。例: 0930 / 22:00 / 26:30"); return; }
  const course = Number(document.getElementById("fCourse").value) || null;
  if (!course) { alert("コース分を選択してください。(60/80/100/120)"); return; }
  const ext = Number(document.getElementById("fExt").value) || 0;
  const customer = hiraToKata(document.getElementById("fCustomer").value.trim()); // ★V-27.3: ひらがなはカタカナで登録
  if (!customer) { alert("顧客名を入力してください。"); return; }
  const phone = document.getElementById("fPhone").value.trim();
  if (!/^\d{4}$/.test(phone)) { alert("下四桁は4桁の数字で入力してください。"); return; }

  const t = state.therapists.find(x => x.id === tid);
  const cap = (t && t.maxCourse) || 120;
  if (course > cap) {
    if (!confirm(`このセラピストのコース上限（${cap}分）を超えています。\nこのまま登録しますか？`)) return;
  }

  const endMin = calcEnd(startMin, course, ext);
  // ★V-27.15: 事前予約は対象日の一覧に対して保存する(表示日と違う場合がある)
  const target = (isAdvance && targetDate !== state.dateKey)
    ? await fetchTargetDateData(targetDate)
    : { reservations: state.reservations, attendance: state.attendance };
  const old = formCtx.editId ? target.reservations.find(x => x.id === formCtx.editId) : null;
  const r = {
    id: formCtx.editId || newGuid(),
    therapistId: tid,
    customer, phoneLast4: phone,
    start: startMin, end: endMin,
    type: old ? old.type : (formCtx.nextDay ? "A" : (formCtx.resType || "B")), // 翌日準備はType A、最短取得はType切り替えに従う
    courseMinutes: course, extensionMinutes: ext,
    customerAttr: document.getElementById("fAttr").value,
    nominationType: document.getElementById("fNom").value,
    paymentType: currentPay(),
    discountAmount: document.getElementById("fDiscount").value === "" ? null : Number(document.getElementById("fDiscount").value),
    opFlag: document.getElementById("fOp").value,
    totalAmount: (() => {
      const v = document.getElementById("fTotal").textContent.replace(/[^\d]/g, "");
      return v ? Number(v) : null;
    })(),
    memo: document.getElementById("fMemo").value,
    staff: old ? (old.staff || "") : loadCurrentStaff(),
    // ★V-27.15/V-28.5: 事前予約フラグと受付営業日(通常レイアウトで編集しても保持)
    ...((isAdvance || (formCtx && formCtx.advanceRecord) || (old && old.advance))
      ? { advance: true, receivedDate: (old && old.receivedDate) || getBusinessDate(new Date()) } : {})
  };

  // 重複・退勤超過の確認(PC: ConfirmBeforeCommit)
  const overlaps = findOverlaps(target.reservations, r, formCtx.editId);
  if (overlaps.length) {
    const list = overlaps.map(o => `・${fmtBiz(o.start)}〜${fmtBiz(o.end)}  ${o.customer} ${o.phoneLast4}`).join("\n");
    if (!confirm(`同一セラピストの既存予約と重なっています。\n\n${list}\n\n登録しますか？`)) return;
  }
  if (isOverShiftEnd(target.attendance, r)) {
    if (!confirm("終了時間が退勤時刻を超過しますが、よろしいですか？")) return;
  }
  // ★V-24/V-25: 開始時刻が「現在時刻(分単位)+準備時間」より前なら確認(新規登録、または開始時刻を変更した編集のみ)
  if (!old || old.start !== startMin) {
    const chk = checkStartTooSoon(targetDate, startMin, new Date(), CFG.calc.prep);
    if (chk.tooSoon) {
      if (!confirm(`開始時刻（${fmtBiz(startMin)}）が、現在時刻＋準備時間${CFG.calc.prep}分（${fmtBiz(chk.limitMin)}）より前になっています。\n\nこのまま登録しますか？`)) return;
    }
  }

  if (formCtx.editId) {
    const i = target.reservations.findIndex(x => x.id === formCtx.editId);
    if (i >= 0) target.reservations[i] = r; else target.reservations.push(r);
  } else {
    target.reservations.push(r);
  }
  saveReservations(targetDate, target.reservations);
  if (targetDate === state.dateKey) state.reservations = target.reservations;

  // ★V-27.15: 事前予約は、その日に時間未定・エリア空欄のシフトを追加する(既存シフトは上書きしない)
  if (isAdvance && !target.attendance.some(a => a.therapistId === tid)) {
    target.attendance = [...target.attendance,
      { therapistId: tid, startMin: null, endMin: null, area: "", snsSuffix: "", undecided: true }];
    saveAttendance(targetDate, target.attendance);
    if (targetDate === state.dateKey) state.attendance = target.attendance;
  }

  // 送信待機の登録・反映(事前予約はメモ貼り付けのみ・顧客送信なし)
  // ★V-28.5: 通常レイアウトで編集した事前予約も送信待機の事前扱いは保持
  const queueAdvance = isAdvance || !!(old && old.advance);
  const curSend = formCtx.editId ? getSendStatus(r.id) : null;
  const sc = isAdvance ? true : document.getElementById("fSendC").checked;
  const st2 = document.getElementById("fSendT").checked;
  if (!formCtx.editId) {
    enqueueSend(r.id, targetDate, queueAdvance); setSendStatus(r.id, sc, st2, targetDate, queueAdvance);
  } else {
    if (curSend.tracked || sc || st2) {
      if (!curSend.tracked) enqueueSend(r.id, targetDate, queueAdvance);
      setSendStatus(r.id, sc, st2, targetDate, queueAdvance);
    }
  }
  refreshSendBadge();
  formPage.classList.remove("open");
  render();
  if (isAdvance && targetDate !== state.dateKey) {
    toast(`事前予約を登録しました（${fmtQueueDate(targetDate)}）`);
  }
});

/* ================= 引継登録(Type:A一括) ================= */
const hoSheet = document.getElementById("hoSheet");
const HO_MAX_ROWS = 20;
document.getElementById("btnHandover").addEventListener("click", () => {
  closeSheets();
  const present = presentTherapists();
  if (present.length === 0) { alert("先に出勤登録をしてください。"); return; }
  document.getElementById("hoRows").innerHTML = "";
  for (let i = 0; i < 5; i++) addHandoverRow();
  openSheet(hoSheet);
});
function addHandoverRow() {
  const wrap = document.getElementById("hoRows");
  if (wrap.children.length >= HO_MAX_ROWS) { toast(`最大${HO_MAX_ROWS}行までです`); return; }
  const present = presentTherapists().map(p => p.t).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const row = document.createElement("div");
  row.className = "ho-row";
  const sel = document.createElement("select");
  sel.className = "c-th";
  sel.innerHTML = `<option value=""></option>` + present.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
  const tm = document.createElement("input");
  tm.className = "c-tm"; tm.placeholder = "2130"; tm.inputMode = "numeric";
  tm.addEventListener("blur", () => {
    const v = parseBizTime(tm.value);
    if (tm.value.trim() !== "") tm.value = v == null ? tm.value : fmtBiz(v);
  });
  const cs = document.createElement("select");
  cs.className = "c-cs";
  cs.innerHTML = `<option value=""></option>` + COURSES.map(c => `<option value="${c}">${c}</option>`).join("");
  const nm = document.createElement("input");
  nm.className = "c-nm"; nm.placeholder = "顧客名";
  const p4 = document.createElement("input");
  p4.className = "c-p4"; p4.placeholder = "0000"; p4.inputMode = "numeric"; p4.maxLength = 4;
  row.append(sel, tm, cs, nm, p4);
  wrap.appendChild(row);
}
document.getElementById("hoAddRow").addEventListener("click", addHandoverRow);
document.getElementById("hoSave").addEventListener("click", () => {
  const rows = [...document.querySelectorAll("#hoRows .ho-row")];
  const errors = [];
  const buffer = [];
  rows.forEach((row, i) => {
    const [sel, tm, cs, nm, p4] = row.children;
    const emptyRow = !sel.value && !tm.value.trim() && !cs.value && !nm.value.trim() && !p4.value.trim();
    if (!sel.value) {
      if (emptyRow) return; // 空行はスキップ(PC版準拠)
      errors.push(`${i + 1}行目: セラピスト未選択`); return;
    }
    const start = parseBizTime(tm.value);
    if (start == null) { errors.push(`${i + 1}行目: 開始時刻が不正（例: 0930 / 21:00 / 26:30）`); return; }
    const course = Number(cs.value) || null;
    if (!course) { errors.push(`${i + 1}行目: コース分(60/80/100/120) 未選択`); return; }
    if (!nm.value.trim()) { errors.push(`${i + 1}行目: 顧客名 未入力`); return; }
    if (!/^\d{4}$/.test(p4.value.trim())) { errors.push(`${i + 1}行目: 下4桁は4桁数字で入力`); return; }
    buffer.push({
      id: newGuid(),
      therapistId: Number(sel.value),
      customer: hiraToKata(nm.value.trim()), phoneLast4: p4.value.trim(),
      start, end: calcEnd(start, course, 0),
      type: "A",
      courseMinutes: course, extensionMinutes: 0,
      customerAttr: "", nominationType: "",
      paymentType: "現金", discountAmount: null, opFlag: "", totalAmount: null,
      memo: "[引継]",
      staff: loadCurrentStaff()
    });
  });
  if (errors.length) { alert(errors.join("\n")); return; }
  if (buffer.length === 0) { alert("有効な行がありません。"); return; }

  // 1件ずつ重複・退勤超過を確認(拒否した行はスキップ = PC版準拠)
  let added = 0;
  for (const r of buffer) {
    const overlaps = findOverlaps(state.reservations, r, null);
    if (overlaps.length) {
      const list = overlaps.map(o => `・${fmtBiz(o.start)}〜${fmtBiz(o.end)}  ${o.customer} ${o.phoneLast4}`).join("\n");
      if (!confirm(`【${r.customer}】同一セラピストの既存予約と重なっています。\n\n${list}\n\n登録しますか？`)) continue;
    }
    if (isOverShiftEnd(state.attendance, r)) {
      if (!confirm(`【${r.customer}】終了時間が退勤時刻を超過しますが、よろしいですか？`)) continue;
    }
    state.reservations.push(r);
    added++;
  }
  if (added > 0) {
    saveReservations(state.dateKey, state.reservations);
    render();
  }
  closeSheets();
  toast(`${added}件登録しました`);
});

/* ================= 送信待機一覧 ================= */
const sqSheet = document.getElementById("sqSheet");
document.getElementById("btnSendQueue").addEventListener("click", () => {
  renderSendQueue();
  openSheet(sqSheet);
});
function renderSendQueue() {
  const body = document.getElementById("sqBody");
  const items = loadPendingSends();
  if (items.length === 0) {
    body.innerHTML = `<div class="sq-empty">送信待機の予約はありません。</div>`;
    refreshSendBadge();
    return;
  }
  body.innerHTML = "";
  const isReception = state.role === "reception";
  for (const it of items) {
    const el = document.createElement("div");
    el.className = "sq-item";
    // ★V-27: 孤児(予約本体が無い送信待機)は消さずに警告表示して残す
    if (it.orphan) {
      el.innerHTML = `
        <div class="sq-line1">
          <span class="dt">${esc(fmtQueueDate(it.date))}</span>
          <span>送信待機データ</span>
        </div>
        <div class="sq-warn">⚠ この予約は削除されています。送るものが残っていないか確認してください。問題なければ下のボタンで消せます（送信漏れ防止のため、自動では消えません）。</div>
        <div class="sq-line2">
          <label><input type="checkbox" class="cq" ${it.customerDone ? "checked" : ""}>顧客送信</label>
          <label><input type="checkbox" class="tq" ${it.therapistDone ? "checked" : ""}>セラピスト送信</label>
        </div>
        <div class="sq-copy-row">
          <button class="sq-dismiss">確認したので消す</button>
        </div>`;
      const syncO = () => {
        const c = el.querySelector(".cq").checked, t = el.querySelector(".tq").checked;
        setSendStatus(it.id, c, t);
        refreshSendBadge();
        if (c && t) { el.remove(); if (!document.querySelector("#sqBody .sq-item")) renderSendQueue(); }
      };
      el.querySelector(".cq").addEventListener("change", syncO);
      el.querySelector(".tq").addEventListener("change", syncO);
      // ★V-27.3: 確認済みならボタン1つで消せるようにする(両方送信済み扱いにして一覧から外す)
      el.querySelector(".sq-dismiss").addEventListener("click", () => {
        setSendStatus(it.id, true, true);
        refreshSendBadge();
        el.remove();
        if (!document.querySelector("#sqBody .sq-item")) renderSendQueue();
      });
      body.appendChild(el);
      continue;
    }
    const cust = it.phoneLast4 ? `${it.customer}（${it.phoneLast4}）` : it.customer;
    el.innerHTML = `
      <div class="sq-line1">
        <span class="dt">${esc(fmtQueueDate(it.date))} ${fmtBiz(it.startMin)}</span>
        ${it.advance ? `<span class="dt">事前予約</span>` : ""}
        <b>${esc(it.therapistName)}</b>
        <span>${esc(cust)}</span>
        ${isReception ? "" : `<button class="sq-open">開く</button>`}
      </div>
      ${it.pendingSync ? `<div class="sq-pend">同期待ち（サーバー確定前）です。確定するまで送信しないでください。</div>` : ""}
      <div class="sq-line2">
        ${it.advance ? "" : `<label><input type="checkbox" class="cq" ${it.customerDone ? "checked" : ""} ${it.pendingSync ? "disabled" : ""}>顧客送信</label>`}
        <label><input type="checkbox" class="tq" ${it.therapistDone ? "checked" : ""} ${it.pendingSync ? "disabled" : ""}>${it.advance ? "メモ貼り付け" : "セラピスト送信"}</label>
      </div>
      ${isReception ? `
      <div class="sq-copy-row">
        ${it.advance ? "" : `<button class="sq-copy sq-copy-c" ${it.pendingSync ? "disabled" : ""}>${it.customerDone ? "顧客用 ✓済" : "顧客用コピー"}</button>`}
        <button class="sq-copy sq-copy-t" ${it.pendingSync ? "disabled" : ""}>${it.advance
          ? (it.therapistDone ? "メモ貼り付け用 ✓済" : "メモ貼り付け用コピー")
          : (it.therapistDone ? "セラピスト文 ✓済" : "セラピスト文コピー")}</button>
      </div>` : ""}`;
    const sync = () => {
      const cq = el.querySelector(".cq");
      const c = it.advance ? true : cq.checked, t = el.querySelector(".tq").checked;
      setSendStatus(it.id, c, t, it.date, it.advance);
      refreshSendBadge();
      if (c && t) {
        el.remove();
        if (!document.querySelector("#sqBody .sq-item")) renderSendQueue();
      }
    };
    const cqEl = el.querySelector(".cq");
    if (cqEl) cqEl.addEventListener("change", sync);
    el.querySelector(".tq").addEventListener("change", sync);
    if (!isReception) {
      el.querySelector(".sq-open").addEventListener("click", () => {
        closeSheets();
        if (state.dateKey !== it.date) { state.dateKey = it.date; reloadDate(); }
        openReservationForm(it.id);
      });
    } else {
      // ★V-27 受付・送信専用: 編集画面を開かず、その場でコピー→送信済みまで完結させる(仕様書§6)
      const copyCBtn = el.querySelector(".sq-copy-c");
      if (copyCBtn) copyCBtn.addEventListener("click", async () => {
        // ★V-27.12: 顧客用コピー(外部テンプレートへ貼る差し込み部分)をコピーして送信済みに
        const msg = buildCustomerCopyForReservation(it.res);
        if (await copyTextToClipboard(msg)) {
          setSendStatus(it.id, true, it.therapistDone);
          toast("顧客用コピーをコピーし、送信済みにしました");
          renderSendQueue();
        } else {
          alert("クリップボードへのコピーに失敗しました。以下を長押しコピーしてください。\n\n" + msg);
        }
      });
      el.querySelector(".sq-copy-t").addEventListener("click", async () => {
        const msg = it.advance
          ? buildMemoMessageForReservation(it.res, it.date)
          : buildTherapistMessageForReservation(it.res);
        if (!msg) { alert("送信文が空になりました。設定の送信フォーマットを確認してください。"); return; }
        if (await copyTextToClipboard(msg)) {
          setSendStatus(it.id, it.advance ? true : it.customerDone, true, it.date, it.advance);
          toast(it.advance ? "メモ貼り付け用をコピーし、済みにしました" : "送信文をコピーし、送信済みにしました");
          renderSendQueue();
        } else {
          alert("クリップボードへのコピーに失敗しました。以下を長押しコピーしてください。\n\n" + msg);
        }
      });
    }
    body.appendChild(el);
  }
  refreshSendBadge();
}
// ★V-27: 予約データからセラピスト送信文を生成する(予約フォーム内のコピー処理と同じ組み立て)
function buildTherapistMessageForReservation(r, dateKey, memo) {
  if (!r) return "";
  const t = state.therapists.find(x => x.id === r.therapistId);
  const nomDef = CFG.nomTypes.find(n => n.name === r.nominationType);
  const applyFee = nomDef ? !!nomDef.fee : r.nominationType === "本";
  const nominationFee = (applyFee && t) ? Math.max(0, t.nominationFee || 0) : 0;
  const inp = {
    start: r.start, end: r.end,
    courseMinutes: r.courseMinutes, extensionMinutes: r.extensionMinutes || 0,
    customerAttr: r.customerAttr || "", customer: r.customer || "", phoneLast4: r.phoneLast4 || "",
    nominationType: r.nominationType || "",
    nominationCopyName: copyNominationName(r.nominationType, CFG.nomTypes), // ★V-28.9
    therapistName: t ? t.name : "",
    nominationFeeApplied: nominationFee,
    discountAmount: r.discountAmount || 0, opFlag: r.opFlag || "", memo: r.memo || "",
    dateKey: dateKey || state.dateKey
  };
  return memo
    ? buildMemoMessage(inp, loadPrices(), loadSendFormat())
    : buildTherapistMessage(inp, loadPrices(), loadSendFormat());
}
// ★V-27.15: 予約データからメモ貼り付け用を生成する
function buildMemoMessageForReservation(r, dateKey) {
  return buildTherapistMessageForReservation(r, dateKey, true);
}
// ★V-27.12: 予約データから顧客用コピーを生成する
function buildCustomerCopyForReservation(r) {
  if (!r) return "";
  const t = state.therapists.find(x => x.id === r.therapistId);
  return buildCustomerCopy({
    start: r.start,
    courseMinutes: r.courseMinutes,
    extensionMinutes: r.extensionMinutes || 0,
    therapistName: t ? t.name : "",
    discountAmount: r.discountAmount || 0
  });
}
function fmtQueueDate(key) {
  const d = dateKeyToDate(key);
  return `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} (${"日月火水木金土"[d.getDay()]})`;
}

/* ================= 担当内勤の切替 ================= */
document.getElementById("staffLink").addEventListener("click", () => {
  if (CFG.staffs.length === 0) {
    alert("担当内勤が未登録です。データ → 設定 →「担当内勤」で登録してください。");
    return;
  }
  const wrap = document.getElementById("staffList");
  wrap.innerHTML = "";
  const cur = loadCurrentStaff();
  for (const name of CFG.staffs) {
    const b = document.createElement("button");
    b.textContent = name + (name === cur ? " ✓" : "");
    if (name === cur) b.className = "cur";
    b.addEventListener("click", () => {
      saveCurrentStaff(name);
      refreshStaffChip();
      closeSheets();
      toast(`担当: ${name}`);
    });
    wrap.appendChild(b);
  }
  openSheet(document.getElementById("staffSheet"));
});

/* ================= 注意点編集(セラピスト名タップ = PC版[M]) ================= */
const cauSheet = document.getElementById("cauSheet");
let cauTargetId = null;
function openCautionEditor(tid) {
  const t = state.therapists.find(x => x.id === tid);
  if (!t) return;
  cauTargetId = tid;
  document.getElementById("cauTitle").childNodes[0].textContent = `注意点編集: ${t.name}`;
  document.getElementById("cauText").value = t.caution || "";
  openSheet(cauSheet);
}
document.getElementById("cauSave").addEventListener("click", () => {
  const t = state.therapists.find(x => x.id === cauTargetId);
  if (t) {
    t.caution = document.getElementById("cauText").value;
    saveTherapists(state.therapists);
    render();
  }
  closeSheets();
});

/* ================= レポート ================= */
const repPage = document.getElementById("repPage");
let repDateKey = null;
document.getElementById("openReport").addEventListener("click", () => {
  closeSheets();
  repDateKey = state.dateKey;
  // 担当フィルタの選択肢: 全 + 設定の担当 + データ上に存在する担当
  const names = new Set(CFG.staffs);
  for (const r of loadReservations(repDateKey)) if (r.staff) names.add(r.staff);
  document.getElementById("repStaff").innerHTML =
    `<option value="">全</option>` + [...names].map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
  document.getElementById("repDateLabel").textContent = fmtDateLabel(repDateKey);
  document.getElementById("repOut").value = "";
  document.getElementById("repCount").textContent = "0件";
  document.getElementById("repStatus").textContent = "日付とTypeを選択して「生成してコピー」を押してください。";
  repPage.classList.add("open");
});
document.getElementById("repBack").addEventListener("click", () => repPage.classList.remove("open"));
function repShift(days) {
  const d = dateKeyToDate(repDateKey);
  d.setDate(d.getDate() + days);
  repDateKey = toDateKey(d);
  document.getElementById("repDateLabel").textContent = fmtDateLabel(repDateKey);
}
document.getElementById("repPrev").addEventListener("click", () => repShift(-1));
document.getElementById("repNext").addEventListener("click", () => repShift(1));
document.getElementById("repBuild").addEventListener("click", async () => {
  const incA = document.getElementById("repA").checked;
  const incB = document.getElementById("repB").checked;
  const status = document.getElementById("repStatus");
  if (!incA && !incB) {
    document.getElementById("repOut").value = "";
    status.textContent = "Type A / Type B のどちらかを選択してください。";
    return;
  }
  const staffFilter = document.getElementById("repStaff").value;
  const items = loadReservations(repDateKey)
    .filter(r => staffFilter === "" || (r.staff || "") === staffFilter)
    .map(r => {
      const t = state.therapists.find(x => x.id === r.therapistId);
      return { ...r, therapistName: t ? t.name : "" };
    });
  const { text, count } = buildReport(items, incA, incB, CFG.nomTypes); // ★V-28.9
  document.getElementById("repOut").value = text;
  document.getElementById("repCount").textContent = `${count}件`;
  if (!text.trim()) { status.textContent = "該当データがありません。"; return; }
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = `コピーしました（${repDateKey}）。`;
  } catch {
    status.textContent = "生成しました。長押しでコピーしてください。";
  }
});

/* ================= セラピスト管理 ================= */
const tmPage = document.getElementById("tmPage");
const RATING_OPTIONS = ["", "◎", "〇", "△", "ー", "✖"];
let tmSelectedId = null;

for (const id of ["tmFace", "tmBody", "tmKan"]) {
  document.getElementById(id).innerHTML =
    RATING_OPTIONS.map(v => `<option value="${v}">${v}</option>`).join("");
}
document.getElementById("openTherapistMgmt").addEventListener("click", () => {
  closeSheets();
  document.getElementById("tmFilter").value = "";
  tmClearForm();
  renderTmList();
  tmPage.classList.add("open");
});
document.getElementById("tmBack").addEventListener("click", () => {
  tmPage.classList.remove("open");
  render(); // 名前・注意点等の変更をタイムテーブルへ反映
});
document.getElementById("tmFilter").addEventListener("input", renderTmList);

function renderTmList() {
  const q = document.getElementById("tmFilter").value;
  const list = state.therapists
    .filter(t => therapistMatches(t.name, q))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase(), "ja"));
  const el = document.getElementById("tmList");
  if (list.length === 0) {
    el.innerHTML = `<div class="tm-empty">該当するセラピストがいません。</div>`;
    return;
  }
  el.innerHTML = "";
  for (const t of list) {
    const d = document.createElement("div");
    d.className = "tm-item" + (t.id === tmSelectedId ? " sel" : "");
    d.innerHTML = `<b>${esc(t.name)}</b><small>${esc(t.memo || "")}</small>`;
    d.addEventListener("click", () => { tmSelect(t.id); });
    el.appendChild(d);
  }
}
// ★V-27.11: 指名料の選択肢を設定から生成。設定に無い既存の指名料も選べるよう追加する
function fillTmFeeOptions(selected) {
  const sel = document.getElementById("tmFee");
  const fees = normalizeNominationFees(CFG && CFG.nominationFees);
  const cur = Number.isInteger(Number(selected)) && Number(selected) >= 0 ? Number(selected) : fees[0];
  if (!fees.includes(cur)) fees.push(cur);
  sel.innerHTML = fees.map(v => `<option value="${v}">${v.toLocaleString()}円</option>`).join("");
  sel.value = String(cur);
  return cur;
}
function tmSelect(id) {
  const t = state.therapists.find(x => x.id === id);
  if (!t) return;
  tmSelectedId = id;
  document.getElementById("tmName").value = t.name;
  document.getElementById("tmFace").value = RATING_OPTIONS.includes(t.face || "") ? (t.face || "") : "";
  document.getElementById("tmBody").value = RATING_OPTIONS.includes(t.body || "") ? (t.body || "") : "";
  document.getElementById("tmKan").value = RATING_OPTIONS.includes(t.kan || "") ? (t.kan || "") : "";
  fillTmFeeOptions(t.nominationFee);
  document.getElementById("tmMax").value =
    t.maxCourse === 60 ? "60分" : t.maxCourse === 80 ? "80分" : t.maxCourse === 100 ? "100分" : "120分";
  document.getElementById("tmCaution").value = t.caution || "";
  document.getElementById("tmInterval").value = t.interval != null && String(t.interval).trim() !== "" ? String(t.interval) : "";
  document.getElementById("tmUpdate").disabled = false;
  document.getElementById("tmDelete").disabled = false;
  tmUpdateMemoPreview();
  renderTmList();
}
function tmClearForm() {
  tmSelectedId = null;
  document.getElementById("tmName").value = "";
  document.getElementById("tmFace").value = "";
  document.getElementById("tmBody").value = "";
  document.getElementById("tmKan").value = "";
  fillTmFeeOptions(normalizeNominationFees(CFG && CFG.nominationFees)[0]);
  document.getElementById("tmMax").value = "120分";
  document.getElementById("tmCaution").value = "";
  document.getElementById("tmInterval").value = "";
  document.getElementById("tmUpdate").disabled = true;
  document.getElementById("tmDelete").disabled = true;
  tmUpdateMemoPreview();
  renderTmList();
}
function tmUpdateMemoPreview() {
  const fee = parseInt(document.getElementById("tmFee").value, 10) || 0; // ★V-27.11
  document.getElementById("tmMemo").value = buildTherapistMemo(
    document.getElementById("tmFace").value,
    document.getElementById("tmBody").value,
    document.getElementById("tmKan").value,
    fee,
    document.getElementById("tmCaution").value);
}
for (const id of ["tmFace", "tmBody", "tmKan", "tmFee", "tmCaution"]) {
  document.getElementById(id).addEventListener("input", tmUpdateMemoPreview);
  document.getElementById(id).addEventListener("change", tmUpdateMemoPreview);
}
document.getElementById("tmInterval").addEventListener("input", e => {
  e.target.value = e.target.value.replace(/[^0-9]/g, ""); // 数字のみ(PC版準拠)
});
function tmBuildFromForm() {
  const name = document.getElementById("tmName").value.trim();
  if (!name) { alert("セラピスト名は必須です。"); return null; }
  const face = document.getElementById("tmFace").value;
  const body = document.getElementById("tmBody").value;
  const kan = document.getElementById("tmKan").value;
  const fee = parseInt(document.getElementById("tmFee").value, 10) || 0; // ★V-27.11
  const maxText = document.getElementById("tmMax").value;
  const maxCourse = maxText.includes("60") ? 60 : maxText.includes("80") ? 80 : maxText.includes("100") ? 100 : 120;
  const caution = document.getElementById("tmCaution").value.trim();
  const ivText = document.getElementById("tmInterval").value.trim();
  let interval = "";
  if (ivText !== "") {
    const v = parseInt(ivText, 10);
    if (isNaN(v)) { alert("インターバルは数字のみです。"); return null; }
    interval = String(v);
  }
  return {
    name, face, body, kan,
    nominationFee: fee, maxCourse, caution, interval,
    memo: buildTherapistMemo(face, body, kan, fee, caution)
  };
}
document.getElementById("tmAdd").addEventListener("click", () => {
  const t = tmBuildFromForm();
  if (!t) return;
  t.id = nextTherapistId();
  state.therapists.push(t);
  saveTherapists(state.therapists);
  tmClearForm();
  toast("追加しました");
});
document.getElementById("tmUpdate").addEventListener("click", () => {
  if (tmSelectedId == null) return;
  const t = tmBuildFromForm();
  if (!t) return;
  t.id = tmSelectedId;
  const i = state.therapists.findIndex(x => x.id === tmSelectedId);
  if (i >= 0) state.therapists[i] = t;
  saveTherapists(state.therapists);
  tmClearForm();
  toast("更新しました");
});
document.getElementById("tmDelete").addEventListener("click", () => {
  if (tmSelectedId == null) return;
  const t = state.therapists.find(x => x.id === tmSelectedId);
  if (!t) return;
  if (!confirm(`選択中のセラピスト『${t.name}』を削除します。よろしいですか？`)) return;
  state.therapists = state.therapists.filter(x => x.id !== tmSelectedId);
  saveTherapists(state.therapists);
  tmClearForm();
  toast("削除しました");
});
document.getElementById("tmClear").addEventListener("click", tmClearForm);

/* ================= 精算 ★M-V13.5 ================= */
const seisanPage = document.getElementById("seisanPage");
document.getElementById("openSeisan").addEventListener("click", () => {
  closeSheets();
  renderSeisanAddSelect();
  renderSeisanCards();
  seisanPage.classList.add("open");
});
document.getElementById("seisanBack").addEventListener("click", () => seisanPage.classList.remove("open"));

function seisanAddedIds() {
  return new Set(state.seisan.map(e => e.therapistId));
}
// ★M-V13.5.1: 検索入力→サジェストではなく、タップ→プルダウン選択の2タップで追加できるようにする
function renderSeisanAddSelect() {
  const sel = document.getElementById("seisanAddSelect");
  const added = seisanAddedIds();
  const list = presentTherapists().map(p => p.t)
    .filter(t => !added.has(t.id))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase(), "ja"));
  sel.innerHTML = `<option value="">＋ セラピストを追加</option>` +
    list.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join("");
  sel.disabled = list.length === 0;
}
document.getElementById("seisanAddSelect").addEventListener("change", (e) => {
  const id = Number(e.target.value);
  if (!id) return;
  state.seisan.push({
    therapistId: id, startingCash: null, transportFee: null,
    miscName: "", miscAmount: null,
    rateFree: null, rateHime: null, rateHon: null,
    deposits: {}
  });
  saveSeisan(state.dateKey, state.seisan);
  renderSeisanAddSelect();
  renderSeisanCards();
});

function seisanReservationsFor(therapistId) {
  return state.reservations
    .filter(r => r.therapistId === therapistId)
    .sort((a, b) => a.start - b.start);
}

function seisanCompute(entry) {
  const t = state.therapists.find(x => x.id === entry.therapistId);
  const prices = loadPrices();
  const rates = { free: entry.rateFree, hime: entry.rateHime, hon: entry.rateHon };
  const reservations = seisanReservationsFor(entry.therapistId);
  const summary = buildSeisanSummary(
    reservations, prices, rates, CFG.options, CFG.nomTypes, t, entry,
    CFG.seisan.roundBaseWoman, CFG.seisan.roundBaseShop
  );
  const alert2 = checkBackRateAlert(summary, CFG.seisan.alertMode, CFG.seisan.alertFixedPercent, rates);
  return { t, reservations, summary, alert2 };
}

function seisanSaveEntry() {
  saveSeisan(state.dateKey, state.seisan);
}

function renderSeisanCards() {
  const wrap = document.getElementById("seisanCards");
  wrap.innerHTML = "";
  document.getElementById("seisanEmpty").classList.toggle("show", state.seisan.length === 0);
  state.seisan.forEach((entry, idx) => {
    wrap.appendChild(buildSeisanCard(entry, idx));
  });
}

function buildSeisanCard(entry, idx) {
  const card = document.createElement("div");
  card.className = "sz-card";
  // ★V-27.6: 同期スナップショットで state.seisan のオブジェクトが差し替わると、カードが掴んだ
  // 古い entry への書き込みは保存対象から外れて消えてしまう(開始金だけ残り他が消える不具合の原因)。
  // イベント発火時は必ず現在の entry を引き直してから書き込む。
  const curEntry = () => state.seisan.find(e => e.therapistId === entry.therapistId) || entry;

  const h4 = document.createElement("h4");
  const del = document.createElement("button");
  del.className = "sz-del";
  del.textContent = "×";
  del.setAttribute("aria-label", "このセラピストの精算を削除");
  del.addEventListener("click", () => {
    const i2 = state.seisan.findIndex(e => e.therapistId === entry.therapistId); // ★V-27.6: 位置でなくIDで探す
    if (i2 >= 0) state.seisan.splice(i2, 1);
    seisanSaveEntry();
    renderSeisanCards();
  });
  const nameSpan = document.createElement("span");
  const t0 = state.therapists.find(x => x.id === entry.therapistId);
  nameSpan.textContent = t0 ? t0.name : "?";
  h4.append(nameSpan, del);
  card.appendChild(h4);

  const numInput = (val, ph) => {
    const i = document.createElement("input");
    i.inputMode = "numeric";
    i.className = "sz-num";
    i.placeholder = ph || "0";
    if (val != null && val !== "") i.value = String(val);
    return i;
  };
  // ★M-V13.5.1: バック率・交通費はタップ→選択のプルダウンに変更(要望対応)
  const selectInput = (className, options, val) => {
    const s = document.createElement("select");
    s.className = className;
    const curStr = (val != null && val !== "") ? String(val) : "";
    let opts = options;
    if (curStr !== "" && !options.some(o => o.value === curStr)) {
      opts = [{ value: curStr, label: `${curStr}(現在の値)` }, ...options];
    }
    for (const o of opts) {
      const op = document.createElement("option");
      op.value = o.value; op.textContent = o.label;
      s.appendChild(op);
    }
    s.value = curStr;
    return s;
  };
  const rateOptions = [
    { value: "", label: "未使用" },
    { value: "50", label: "50%" }, { value: "55", label: "55%" }, { value: "60", label: "60%" },
    { value: "65", label: "65%" }, { value: "70", label: "70%" }, { value: "75", label: "75%" }
  ];
  const transportOptions = [{ value: "0", label: "無" }, { value: "1000", label: "1000円" }];
  const fg = (labelText, inputEl) => {
    const d = document.createElement("div");
    d.className = "fg";
    const l = document.createElement("label"); l.textContent = labelText;
    d.append(l, inputEl);
    return d;
  };

  // 開始金(単独行・重要項目なので大きめ表示)
  const rowStart = document.createElement("div"); rowStart.className = "sz-row";
  const inStart = numInput(entry.startingCash, "0");
  inStart.classList.add("sz-num-lg");
  rowStart.append(fg("開始金(円)", inStart));
  card.appendChild(rowStart);

  // 雑費 名称
  const rowMiscName = document.createElement("div"); rowMiscName.className = "sz-row";
  const inMiscName = document.createElement("input");
  inMiscName.className = "sz-text";
  inMiscName.placeholder = "例: 備品代(任意)";
  if (entry.miscName) inMiscName.value = entry.miscName;
  rowMiscName.append(fg("雑費 名称(任意)", inMiscName));
  card.appendChild(rowMiscName);

  // 交通費(選択式)・雑費 金額
  const row2 = document.createElement("div"); row2.className = "sz-row";
  const inTransport = selectInput("sz-select", transportOptions, entry.transportFee);
  const inMiscAmount = numInput(entry.miscAmount, "0");
  row2.append(fg("交通費", inTransport), fg("雑費 金額(円)", inMiscAmount));
  card.appendChild(row2);

  // バック率(選択式・3列シンプル表示)
  const row3 = document.createElement("div"); row3.className = "sz-row sz-row-3";
  const inRateFree = selectInput("sz-select", rateOptions, entry.rateFree);
  const inRateHime = selectInput("sz-select", rateOptions, entry.rateHime);
  const inRateHon = selectInput("sz-select", rateOptions, entry.rateHon);
  row3.append(fg("フリー(%)", inRateFree), fg("姫予約(%)", inRateHime), fg("本指名(%)", inRateHon));
  card.appendChild(row3);

  // 予約一覧+預かり金入力
  const reservations = seisanReservationsFor(entry.therapistId);
  const resSection = document.createElement("div");
  resSection.className = "sz-section";
  const resTitle = document.createElement("div");
  resTitle.className = "sz-section-title";
  resTitle.textContent = "本日の予約・預かり金";
  resSection.appendChild(resTitle);
  if (reservations.length === 0) {
    const p = document.createElement("div");
    p.className = "sz-empty-res";
    p.textContent = "本日のこのセラピストの予約はありません。";
    resSection.appendChild(p);
  } else {
    const head = document.createElement("div");
    head.className = "sz-res-head";
    head.innerHTML = `<span style="flex:1">予約</span><span style="width:88px;text-align:center">預かり金</span>`;
    resSection.appendChild(head);
    for (const r of reservations) {
      const row = document.createElement("div");
      row.className = "sz-res-row";
      const info = document.createElement("div");
      info.className = "sz-r-info";
      let durTxt = `${r.courseMinutes}分`;
      if ((r.extensionMinutes || 0) > 0) durTxt += `+${r.extensionMinutes}分`;
      info.textContent = `${fmtBiz(r.start)} ${durTxt} ${r.nominationType || ""} ${r.customer || ""}`;
      const depInput = document.createElement("input");
      depInput.className = "sz-r-dep";
      depInput.inputMode = "numeric";
      depInput.dataset.resId = r.id;
      const cur = entry.deposits ? entry.deposits[r.id] : undefined;
      if (cur != null && cur !== "") depInput.value = String(cur);
      depInput.addEventListener("change", () => {
        const v = depInput.value.trim();
        const ce = curEntry(); // ★V-27.6
        ce.deposits = ce.deposits || {};
        if (v === "") delete ce.deposits[r.id];
        else ce.deposits[r.id] = Number(v) || 0;
        seisanSaveEntry();
        updateSeisanResult(ce, card);
      });
      row.append(info, depInput);
      resSection.appendChild(row);

      const expectLine = document.createElement("div");
      expectLine.className = "sz-r-expect";
      expectLine.dataset.resId = r.id;
      expectLine.style.display = "none";
      resSection.appendChild(expectLine);
    }
  }
  card.appendChild(resSection);

  // 入力変更で保存+再計算
  const bind = (el, key, isText) => {
    el.addEventListener("change", () => {
      const v = el.value.trim();
      const ce = curEntry(); // ★V-27.6
      ce[key] = isText ? v : (v === "" ? null : Number(v) || 0);
      seisanSaveEntry();
      updateSeisanResult(ce, card);
    });
  };
  bind(inStart, "startingCash");
  bind(inTransport, "transportFee");
  bind(inMiscName, "miscName", true);
  bind(inMiscAmount, "miscAmount");
  bind(inRateFree, "rateFree");
  bind(inRateHime, "rateHime");
  bind(inRateHon, "rateHon");

  // 結果表示欄
  const result = document.createElement("div");
  result.className = "sz-result";
  card.appendChild(result);

  // コピーボタン
  const btns = document.createElement("div");
  btns.className = "sz-btns";
  const copyBtn = document.createElement("button");
  copyBtn.className = "tm-main";
  copyBtn.textContent = "送信文をコピー";
  copyBtn.addEventListener("click", async () => {
    const { t, summary } = seisanCompute(curEntry()); // ★V-27.6: 最新の入力で計算する
    if (summary.missingRateCategories.length > 0) {
      alert("バック率が未入力の種別があります。先に入力してください。");
      return;
    }
    if (summary.depositMismatches.length > 0) {
      alert(`預かり金がシステム計算値と一致しない予約が${summary.depositMismatches.length}件あります。赤字の欄を確認・修正してからコピーしてください。`);
      return;
    }
    const msg = buildSeisanMessage(t ? t.name : "", summary, loadSeisanFormat());
    if (await copyTextToClipboard(msg)) toast("送信文をコピーしました");
    else alert("クリップボードへのコピーに失敗しました。以下を長押しコピーしてください。\n\n" + msg);
  });
  btns.appendChild(copyBtn);
  card.appendChild(btns);

  updateSeisanResult(entry, card);
  return card;
}

function updateSeisanResult(entry, card) {
  const { summary, alert2, reservations } = seisanCompute(entry);
  const result = card.querySelector(".sz-result");

  // 預かり金の突合せ表示(不一致の予約入力欄を赤くする)
  const mismatchMap = new Map(summary.depositMismatches.map(m => [String(m.reservationId), m.expected]));
  card.querySelectorAll(".sz-r-dep").forEach(inp => {
    const expected = mismatchMap.get(inp.dataset.resId);
    const isMismatch = expected != null;
    inp.classList.toggle("mismatch", isMismatch);
    const line = card.querySelector(`.sz-r-expect[data-res-id="${inp.dataset.resId}"]`);
    if (line) {
      if (isMismatch) { line.style.display = ""; line.textContent = `⚠ システム計算値と不一致(想定: ${expected.toLocaleString()}円)`; }
      else { line.style.display = "none"; line.textContent = ""; }
    }
  });

  const unenteredCount = reservations.filter(r => {
    const v = entry.deposits ? entry.deposits[r.id] : undefined;
    return v == null || v === "";
  }).length;

  let html = "";
  if (summary.missingRateCategories.length > 0) {
    const labels = summary.missingRateCategories.map(c => BACK_CATEGORY_LABEL_JS[c]).join("・");
    html += `<div class="sz-err">⚠ 「${labels}」の予約がありますが、バック率が未入力です。入力してください。</div>`;
  }
  if (summary.depositMismatches.length > 0) {
    html += `<div class="sz-err">⚠ 預かり金がシステム計算値と一致しない予約が${summary.depositMismatches.length}件あります。</div>`;
  }
  if (unenteredCount > 0) {
    html += `<div class="sz-err">未入力の預かり金が${unenteredCount}件あります。</div>`;
  }
  html += `女性給(生合計) → <b>${summary.womanRawTotal.toLocaleString()}円</b><br>`;
  html += `単数四捨五入後(本日の報酬) → <b>${summary.womanRounded.toLocaleString()}円</b><br>`;
  html += `預かり金合計 → ${summary.depositTotal.toLocaleString()}円<br>`;
  html += `店落ち → ${summary.shopCutRounded.toLocaleString()}円<br>`;
  html += `<span class="sz-final">釣り銭(開始金+店落ち) → ${summary.change.toLocaleString()}円</span>`;
  if (alert2) {
    html += `<div class="sz-alert">⚠ 女性給が想定より低くなっています。バック率の入力を確認してください。</div>`;
  }
  result.innerHTML = html;
}
const BACK_CATEGORY_LABEL_JS = { free: "フリー", hime: "姫予約", hon: "本指名" };

/* ================= 設定画面 ================= */
const setPage = document.getElementById("setPage");
document.getElementById("openSettings").addEventListener("click", () => {
  closeSheets();
  loadSettingsIntoForm();
  setPage.classList.add("open");
});
document.getElementById("setBack").addEventListener("click", () => setPage.classList.remove("open"));

function loadSettingsIntoForm() {
  const p = loadPrices();
  document.getElementById("sp60").value = p.coursePrice[60];
  document.getElementById("sp80").value = p.coursePrice[80];
  document.getElementById("sp100").value = p.coursePrice[100];
  document.getElementById("sp120").value = p.coursePrice[120];
  document.getElementById("spExtMin").value = p.extensionUnitMinutes;
  document.getElementById("spExtPrice").value = p.extensionUnitPrice;
  document.getElementById("sDiscounts").value = loadDiscounts().join("\n");
  document.getElementById("sNominationFees").value = CFG.nominationFees.join("\n"); // ★V-27.11
  document.getElementById("sAttrs").value = CFG.attrs.join("\n");
  document.getElementById("sStaffs").value = CFG.staffs.join("\n");
  document.getElementById("sAreas").value = CFG.areas.join("\n");
  document.getElementById("scPrep").value = CFG.calc.prep;
  document.getElementById("scIv").value = CFG.calc.defaultInterval;
  document.getElementById("scRound").value = CFG.calc.roundTo;
  // ★V-28: 翌日準備
  document.getElementById("sShiftUrl").value = CFG.shiftReceiver.url;
  document.getElementById("sShiftToken").value = CFG.shiftReceiver.token;
  document.getElementById("sFreeSlotThreshold").value = CFG.freeSlotEndThresholdHours;
  // 指名種別
  const nomWrap = document.getElementById("sNomRows");
  nomWrap.innerHTML = "";
  for (const n of CFG.nomTypes) { const d = resolveNomType(n.name, CFG.nomTypes); addNomRow(n.name, n.fee, d.category, (n.copyName || "")); } // ★V-28.9
  // オプション
  const opWrap = document.getElementById("sOpRows");
  opWrap.innerHTML = "";
  for (const o of CFG.options) addOpRow(o.name, o.price);
  // ★M-V12: 送信フォーマット
  const sf = loadSendFormat();
  document.getElementById("sSendTemplate").value = sf.therapistTemplate;
  document.getElementById("sMemoTemplate").value = sf.memoTemplate;
  const arWrap = document.getElementById("sAttrRuleRows");
  arWrap.innerHTML = "";
  for (const r of sf.attrMap) addAttrRuleRow(r.input, r.nom, r.output);
  const npWrap = document.getElementById("sNomPhraseRows");
  npWrap.innerHTML = "";
  for (const m of sf.nomPhrases) addNomPhraseRow(m.input, m.output);
  // ★M-V13.5: 精算設定
  document.getElementById("szRoundWoman").value = CFG.seisan.roundBaseWoman;
  document.getElementById("szRoundShop").value = CFG.seisan.roundBaseShop;
  document.getElementById("szAlertMode").value = CFG.seisan.alertMode;
  document.getElementById("szAlertPercent").value = CFG.seisan.alertFixedPercent;
  const zf = loadSeisanFormat();
  document.getElementById("szMsgHeader").value = zf.header;
  document.getElementById("szMsgFooter").value = zf.footer;
}
/* ★M-V12: 属性表示ルール行(属性/指名/表示) */
function addAttrRuleRow(attr = "", nom = "", output = "") {
  const wrap = document.getElementById("sAttrRuleRows");
  const row = document.createElement("div");
  row.className = "set-row";
  row.innerHTML = `<input class="s-sm s-attr" placeholder="属性" value="${esc(attr)}">` +
    `<input class="s-sm s-nom" placeholder="指名" value="${esc(nom)}">` +
    `<input class="s-name s-out" placeholder="表示" value="${esc(output)}">` +
    `<button class="s-del" type="button">×</button>`;
  row.querySelector(".s-del").addEventListener("click", () => row.remove());
  wrap.appendChild(row);
}
/* ★M-V12: 指名文言行(指名種別/追加文言) */
function addNomPhraseRow(input = "", output = "") {
  const wrap = document.getElementById("sNomPhraseRows");
  const row = document.createElement("div");
  row.className = "set-row";
  row.innerHTML = `<input class="s-sm s-nom" placeholder="指名" value="${esc(input)}">` +
    `<input class="s-name s-out" placeholder="追加文言" value="${esc(output)}">` +
    `<button class="s-del" type="button">×</button>`;
  row.querySelector(".s-del").addEventListener("click", () => row.remove());
  wrap.appendChild(row);
}
function addNomRow(name = "", fee = false, category = "", copyName = "") { // ★V-28.9: 報酬区分・コピー表示
  const wrap = document.getElementById("sNomRows");
  const row = document.createElement("div");
  row.className = "set-row nom-row";
  const cat = ["free", "hime", "hon"].includes(category) ? category : inferBackCategory(name);
  row.innerHTML = `<input class="s-name" placeholder="種別名" value="${esc(name)}">` +
    `<select class="s-cat" title="報酬区分">` +
    `<option value="free"${cat === "free" ? " selected" : ""}>フリー</option>` +
    `<option value="hime"${cat === "hime" ? " selected" : ""}>姫予約</option>` +
    `<option value="hon"${cat === "hon" ? " selected" : ""}>本指名</option></select>` +
    `<input class="s-copy" placeholder="コピー表示" title="コピー表示(空欄は種別名)" value="${esc(copyName)}">` +
    `<label class="s-fee"><input type="checkbox" ${fee ? "checked" : ""}>指名料</label>` +
    `<button class="s-del">×</button>`;
  row.querySelector(".s-del").addEventListener("click", () => row.remove());
  wrap.appendChild(row);
}
function addOpRow(name = "", price = 0) {
  const wrap = document.getElementById("sOpRows");
  const row = document.createElement("div");
  row.className = "set-row";
  row.innerHTML = `<input class="s-name" placeholder="オプション名" value="${esc(name)}">` +
    `<input class="s-price" inputmode="numeric" placeholder="金額" value="${price}">` +
    `<button class="s-del">×</button>`;
  row.querySelector(".s-del").addEventListener("click", () => row.remove());
  wrap.appendChild(row);
}
document.getElementById("sNomAdd").addEventListener("click", () => addNomRow());
document.getElementById("sOpAdd").addEventListener("click", () => addOpRow());
// ★M-V12: 送信フォーマットの行追加・テンプレート初期化
document.getElementById("sAttrRuleAdd").addEventListener("click", () => addAttrRuleRow());
document.getElementById("sNomPhraseAdd").addEventListener("click", () => addNomPhraseRow());
document.getElementById("sSendTplReset").addEventListener("click", () => {
  if (confirm("テンプレートを初期値に戻しますか？")) {
    document.getElementById("sSendTemplate").value = DEFAULT_SEND_FORMAT.therapistTemplate;
  }
});
document.getElementById("sMemoTplReset").addEventListener("click", () => {
  if (confirm("メモ用テンプレートを初期値（日付＋通常テンプレート）に戻しますか？")) {
    document.getElementById("sMemoTemplate").value =
      `{日付}({曜日})\n${document.getElementById("sSendTemplate").value}`;
  }
});
document.getElementById("szMsgReset").addEventListener("click", () => { // ★M-V13.5
  if (confirm("精算送信文のヘッダー/フッターを初期値に戻しますか？")) {
    document.getElementById("szMsgHeader").value = DEFAULT_SEISAN_FORMAT.header;
    document.getElementById("szMsgFooter").value = DEFAULT_SEISAN_FORMAT.footer;
  }
});

document.getElementById("setSave").addEventListener("click", () => {
  // 料金
  const nums = {};
  for (const [id, label] of [["sp60","60分"],["sp80","80分"],["sp100","100分"],["sp120","120分"],
                             ["spExtMin","延長単位(分)"],["spExtPrice","延長単価"]]) {
    const v = parseInt(document.getElementById(id).value, 10);
    if (isNaN(v) || v < 0) { alert(`料金設定: ${label} は0以上の数字で入力してください。`); return; }
    nums[id] = v;
  }
  if (nums.spExtMin < 1) { alert("延長単位(分)は1以上にしてください。"); return; }
  // 割引
  const discounts = [];
  for (const line of document.getElementById("sDiscounts").value.split(/\r?\n/)) {
    const t = line.trim();
    if (t === "") continue;
    const v = parseInt(t, 10);
    if (isNaN(v) || v < 0) { alert(`割引: 「${t}」は数字で入力してください。`); return; }
    discounts.push(v);
  }
  if (discounts.length === 0) discounts.push(0);
  // ★V-27.11: 指名料の選択肢
  const nominationFees = [];
  for (const line of document.getElementById("sNominationFees").value.split(/\r?\n/)) {
    const t = line.trim().replace(/,/g, "").replace(/円$/, "");
    if (t === "") continue;
    const v = Number(t);
    if (!Number.isInteger(v) || v < 0) { alert(`指名料の選択肢: 「${line.trim()}」は0以上の整数で入力してください。`); return; }
    if (!nominationFees.includes(v)) nominationFees.push(v);
  }
  if (nominationFees.length === 0) { alert("指名料の選択肢を1つ以上入力してください。"); return; }
  // 属性・エリア
  const attrs = document.getElementById("sAttrs").value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const staffs = document.getElementById("sStaffs").value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (new Set(staffs).size !== staffs.length) { alert("担当内勤の名前が重複しています。"); return; }
  const areas = document.getElementById("sAreas").value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (attrs.length === 0) { alert("顧客属性を1つ以上入力してください。"); return; }
  if (areas.length === 0) { alert("エリアを1つ以上入力してください。"); return; }
  if (new Set(areas).size !== areas.length) { alert("エリア名が重複しています。"); return; }
  // 指名種別
  const nomTypes = [];
  for (const row of document.querySelectorAll("#sNomRows .set-row")) {
    const name = row.querySelector(".s-name").value.trim();
    if (name === "") continue;
    if (nomTypes.some(n => n.name === name)) { alert(`指名種別「${name}」が重複しています。`); return; }
    nomTypes.push({ // ★V-28.9
      name,
      fee: row.querySelector('input[type="checkbox"]').checked,
      category: row.querySelector(".s-cat").value,
      copyName: row.querySelector(".s-copy").value.trim()
    });
  }
  if (nomTypes.length === 0) { alert("指名種別を1つ以上入力してください。"); return; }
  // オプション
  const options = [];
  for (const row of document.querySelectorAll("#sOpRows .set-row")) {
    const name = row.querySelector(".s-name").value.trim();
    if (name === "") continue;
    const v = parseInt(row.querySelector(".s-price").value, 10);
    if (isNaN(v) || v < 0) { alert(`オプション「${name}」の金額は0以上の数字で入力してください。`); return; }
    if (options.some(o => o.name === name)) { alert(`オプション「${name}」が重複しています。`); return; }
    options.push({ name, price: v });
  }
  // 最短計算
  const prep = parseInt(document.getElementById("scPrep").value, 10);
  const iv = parseInt(document.getElementById("scIv").value, 10);
  const round = parseInt(document.getElementById("scRound").value, 10);
  if (isNaN(prep) || prep < 0) { alert("準備時間は0以上の数字で入力してください。"); return; }
  if (isNaN(iv) || iv < 0) { alert("既定インターバルは0以上の数字で入力してください。"); return; }
  if (isNaN(round) || round < 1) { alert("基準時刻の丸め(分)は1以上の数字で入力してください。"); return; }
  // ★V-28: 翌日準備
  const shiftUrl = document.getElementById("sShiftUrl").value.trim().replace(/\/+$/, "");
  const shiftToken = document.getElementById("sShiftToken").value.trim();
  const freeSlotThreshold = parseFloat(document.getElementById("sFreeSlotThreshold").value);
  if (isNaN(freeSlotThreshold) || freeSlotThreshold < 0) { alert("空き枠の終了時刻表示の閾値（時間）は0以上の数字で入力してください。"); return; }

  // ★M-V12: 送信フォーマット(PC: SettingsDialog と同一の検証)
  const attrRules = [];
  for (const row of document.querySelectorAll("#sAttrRuleRows .set-row")) {
    const attr = row.querySelector(".s-attr").value.trim();
    const nom = row.querySelector(".s-nom").value.trim();
    const output = row.querySelector(".s-out").value.trim();
    if (attr === "" && nom === "" && output === "") continue; // 空行は無視
    if (attrRules.some(r => r.input === attr && r.nom === nom)) {
      alert(`属性表示変換: 属性「${attr || "（空欄）"}」×指名「${nom || "（空欄）"}」の行が重複しています。`);
      return;
    }
    attrRules.push({ input: attr, nom, output });
  }
  const nomPhrases = [];
  for (const row of document.querySelectorAll("#sNomPhraseRows .set-row")) {
    const input = row.querySelector(".s-nom").value.trim();
    const output = row.querySelector(".s-out").value.trim();
    if (input === "") continue;
    if (nomPhrases.some(m => m.input === input)) {
      alert(`指名文言: 指名種別「${input}」が重複しています。`);
      return;
    }
    nomPhrases.push({ input, output });
  }
  let sendTemplate = document.getElementById("sSendTemplate").value.replace(/\r\n/g, "\n");
  if (!sendTemplate.trim()) sendTemplate = DEFAULT_SEND_FORMAT.therapistTemplate;
  let memoTemplate = document.getElementById("sMemoTemplate").value.replace(/\r\n/g, "\n");
  if (!memoTemplate.trim()) memoTemplate = `{日付}({曜日})\n${sendTemplate}`;

  // ★M-V13.5: 精算設定
  const roundWoman = parseInt(document.getElementById("szRoundWoman").value, 10);
  const roundShop = parseInt(document.getElementById("szRoundShop").value, 10);
  const alertMode = document.getElementById("szAlertMode").value === "minRate" ? "minRate" : "fixed";
  const alertPercent = parseInt(document.getElementById("szAlertPercent").value, 10);
  if (isNaN(roundWoman) || roundWoman < 0 || roundWoman > 999) { alert("女性給 丸め基準値は0〜999で入力してください。"); return; }
  if (isNaN(roundShop) || roundShop < 0 || roundShop > 999) { alert("店落ち 丸め基準値は0〜999で入力してください。"); return; }
  if (isNaN(alertPercent) || alertPercent < 0 || alertPercent > 100) { alert("バック率アラートの固定値(%)は0〜100で入力してください。"); return; }
  let seisanHeader = document.getElementById("szMsgHeader").value.replace(/\r\n/g, "\n");
  let seisanFooter = document.getElementById("szMsgFooter").value.replace(/\r\n/g, "\n");

  const p = loadPrices();
  p.coursePrice = { 60: nums.sp60, 80: nums.sp80, 100: nums.sp100, 120: nums.sp120 };
  p.extensionUnitMinutes = nums.spExtMin;
  p.extensionUnitPrice = nums.spExtPrice;
  savePrices(p);
  saveDiscounts(discounts);
  const s = { staffs, attrs, nomTypes, options, nominationFees, areas, calc: { prep, defaultInterval: iv, roundTo: round },
    shiftReceiver: { url: shiftUrl, token: shiftToken }, freeSlotEndThresholdHours: freeSlotThreshold, // ★V-28
    seisan: { roundBaseWoman: roundWoman, roundBaseShop: roundShop, alertMode, alertFixedPercent: alertPercent } };
  saveSettings(s);
  // ★M-V12: 送信フォーマットの保存(PCと同一のJSON構造)
  saveSendFormat({ therapistTemplate: sendTemplate, memoTemplate, attrMap: attrRules, nomPhrases });
  saveSeisanFormat({ header: seisanHeader, footer: seisanFooter }); // ★M-V13.5
  CFG = loadSettings();
  // 現在の担当がリストから消えていたらリセット
  if (loadCurrentStaff() && !CFG.staffs.includes(loadCurrentStaff())) saveCurrentStaff("");
  refreshStaffChip();
  setPage.classList.remove("open");
  render();
  toast("設定を保存しました");
});

/* ================= クラウド同期(GitHub) ================= */
const SYNC_PATH = "este-data.json";
function loadSyncConfig() { return LS.get("este.sync", null); }
function saveSyncConfig(c) { LS.set("este.sync", c); }
function loadSyncState() { return LS.get("este.syncState", null); }
function saveSyncState(s) { LS.set("este.syncState", s); }

function collectDataDump() {
  const dump = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith("este.")) continue;
    if (k === "este.sync" || k === "este.syncState") continue; // トークン等は預けない
    // ★V-27: 端末ごとの役割・端末名・送信待ちキューは端末固有なので預けない
    if (k === "este.role" || k === "este.deviceName" || k === "este.fbOutbox") continue;
    dump[k] = localStorage.getItem(k);
  }
  return dump;
}
function applyDataDump(dump) {
  // 同期設定以外の este.* を置き換え
  const keep = {};
  for (const k of ["este.sync", "este.syncState", "este.role", "este.deviceName", "este.fbOutbox"]) { // ★V-27: 端末固有の値は保持
    const v = localStorage.getItem(k);
    if (v != null) keep[k] = v;
  }
  const del = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith("este.")) del.push(k);
  }
  for (const k of del) localStorage.removeItem(k);
  for (const [k, v] of Object.entries(keep)) localStorage.setItem(k, v);
  for (const [k, v] of Object.entries(dump)) localStorage.setItem(k, v);
  state.therapists = loadTherapists();
  CFG = loadSettings();
  refreshStaffChip();
  reloadDate();
}
function localChangedSince(ts) {
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !k.startsWith("este.meta.")) continue;
    const v = Number(localStorage.getItem(k));
    if (Number.isFinite(v) && v > ts) return true;
  }
  return false;
}
// UTF-8 <-> base64
function b64EncodeUtf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}
function b64DecodeUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
function ghHeaders(cfg) {
  return {
    "Authorization": "Bearer " + cfg.token,
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
}
function ghUrl(cfg) {
  return `https://api.github.com/repos/${cfg.repo}/contents/${SYNC_PATH}`;
}
// クラウドの現状取得: {exists, sha, payload} / 認証エラー等はthrow
async function cloudFetch(cfg) {
  const res = await fetch(ghUrl(cfg), { headers: ghHeaders(cfg), cache: "no-store" });
  if (res.status === 404) return { exists: false, sha: null, payload: null };
  if (res.status === 401 || res.status === 403) throw new Error("認証エラー: トークンを確認してください");
  if (!res.ok) throw new Error("取得失敗: HTTP " + res.status);
  const obj = await res.json();
  let payload = null;
  let b64 = obj.content || "";
  // ★V-26.2: Contents APIは1MB超のファイルで中身(content)を返さない(encoding:"none")。
  // その場合はGit Blobs APIからsha経由で中身を取り直す(〜100MBまで可)。
  if ((!b64 || obj.encoding === "none") && obj.sha) {
    const bres = await fetch(`https://api.github.com/repos/${cfg.repo}/git/blobs/${obj.sha}`, { headers: ghHeaders(cfg), cache: "no-store" });
    if (bres.status === 401 || bres.status === 403) throw new Error("認証エラー: トークンを確認してください");
    if (!bres.ok) throw new Error("取得失敗: HTTP " + bres.status);
    const bobj = await bres.json();
    b64 = bobj.content || "";
  }
  try { payload = JSON.parse(b64DecodeUtf8(b64)); } catch { payload = null; }
  return { exists: true, sha: obj.sha, payload };
}
async function cloudPut(cfg, payload, sha) {
  const body = {
    message: `este-mobile deposit ${new Date().toISOString()}`,
    content: b64EncodeUtf8(JSON.stringify(payload))
  };
  if (sha) body.sha = sha;
  const res = await fetch(ghUrl(cfg), {
    method: "PUT", headers: { ...ghHeaders(cfg), "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (res.status === 401 || res.status === 403) throw new Error("認証エラー: トークンを確認してください");
  if (res.status === 409 || res.status === 422) throw new Error("競合が発生しました。もう一度「預ける」を押してください");
  if (!res.ok) throw new Error("保存失敗: HTTP " + res.status);
}
function requireSyncConfig() {
  const cfg = loadSyncConfig();
  if (!cfg || !cfg.token || !cfg.repo) {
    closeSheets();
    openSyncConfig();
    return null;
  }
  return cfg;
}

// ☁ 預ける
document.getElementById("cloudPush").addEventListener("click", async () => {
  const cfg = requireSyncConfig();
  if (!cfg) return;
  const btn = document.getElementById("cloudPush");
  btn.disabled = true;
  try {
    const cur = await cloudFetch(cfg);
    const st = loadSyncState() || { lastCloudSeen: 0, lastSyncAt: 0 };
    if (cur.exists && cur.payload && Number(cur.payload.exportedAt || 0) > Number(st.lastCloudSeen || 0)) {
      if (!confirm("クラウドに別の端末から預けられた新しいデータがあります。\nこの端末の内容で上書きして預けますか？")) { btn.disabled = false; return; }
    }
    const payload = { app: "este-mobile", version: 2, exportedAt: Date.now(), data: collectDataDump() };
    await cloudPut(cfg, payload, cur.sha);
    saveSyncState({ lastCloudSeen: payload.exportedAt, lastSyncAt: Date.now() });
    refreshSyncInfo();
    closeSheets();
    toast("☁ 預けました");
  } catch (e) {
    alert("預けられませんでした。\n" + e.message);
  }
  btn.disabled = false;
});

// ☁ 受け取る(手動)
document.getElementById("cloudPull").addEventListener("click", async () => {
  const cfg = requireSyncConfig();
  if (!cfg) return;
  const btn = document.getElementById("cloudPull");
  btn.disabled = true;
  try {
    const cur = await cloudFetch(cfg);
    if (!cur.exists || !cur.payload || cur.payload.app !== "este-mobile" || !cur.payload.data) {
      alert("クラウドに預けたデータがまだありません。先に「預ける」を実行してください。");
      btn.disabled = false; return;
    }
    if (!confirm("この端末のデータをクラウドの内容で上書きします。よろしいですか？")) { btn.disabled = false; return; }
    applyDataDump(cur.payload.data);
    saveSyncState({ lastCloudSeen: Number(cur.payload.exportedAt || 0), lastSyncAt: Date.now() });
    refreshSyncInfo();
    closeSheets();
    toast("☁ 受け取りました");
  } catch (e) {
    alert("受け取れませんでした。\n" + e.message);
  }
  btn.disabled = false;
});

// 起動時の自動受信
async function autoReceive() {
  const cfg = loadSyncConfig();
  const st = loadSyncState();
  if (!cfg || !cfg.token || !cfg.repo || !st) return; // 一度も同期していない端末では自動適用しない
  if (navigator.onLine === false) return;
  try {
    const cur = await cloudFetch(cfg);
    if (!cur.exists || !cur.payload || cur.payload.app !== "este-mobile" || !cur.payload.data) return;
    const cloudAt = Number(cur.payload.exportedAt || 0);
    if (cloudAt <= Number(st.lastCloudSeen || 0)) return; // 新しいものなし
    if (localChangedSince(Number(st.lastSyncAt || 0))) {
      if (!confirm("クラウドに新しいデータがあります。\nこの端末には未預けの変更があります。クラウドの内容で上書きしますか？\n(キャンセル=この端末のまま。あとで「預ける」か「受け取る」を選べます)")) return;
    }
    applyDataDump(cur.payload.data);
    saveSyncState({ lastCloudSeen: cloudAt, lastSyncAt: Date.now() });
    refreshSyncInfo();
    toast("☁ クラウドの最新データを受信しました");
  } catch (e) {
    // オフライン等は黙って続行(オフラインファースト)
    console.warn("auto receive skipped:", e.message);
  }
}

/* ---- 同期設定シート ---- */
function openSyncConfig() {
  const cfg = loadSyncConfig() || { token: "", repo: "" };
  document.getElementById("syRepo").value = cfg.repo || "";
  document.getElementById("syToken").value = cfg.token || "";
  refreshSyncInfo();
  openSheet(document.getElementById("syncSheet"));
}
document.getElementById("openSyncConfig").addEventListener("click", () => { closeSheets(); openSyncConfig(); });
function refreshSyncInfo() {
  const el = document.getElementById("syInfo");
  if (!el) return;
  const st = loadSyncState();
  el.textContent = st && st.lastSyncAt
    ? "最終同期: " + new Date(st.lastSyncAt).toLocaleString("ja-JP")
    : "まだ同期していません";
}
document.getElementById("syTest").addEventListener("click", async () => {
  const repo = document.getElementById("syRepo").value.trim();
  const token = document.getElementById("syToken").value.trim();
  if (!repo.includes("/") || !token) { alert("リポジトリ名(ユーザー名/リポジトリ名)とトークンを入力してください。"); return; }
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}`, {
      headers: { "Authorization": "Bearer " + token, "Accept": "application/vnd.github+json" }, cache: "no-store"
    });
    if (res.status === 401 || res.status === 403) throw new Error("認証エラー: トークンが無効か権限不足です");
    if (res.status === 404) throw new Error("リポジトリが見つかりません(名前の誤り、またはトークンにこのリポジトリへの権限が無い)");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const meta = await res.json();
    alert(meta.private ? "接続OK(非公開リポジトリ)" : "接続OKですが、このリポジトリは【公開】です。\n業務データを預けるので、非公開(Private)リポジトリの使用を強くおすすめします。");
  } catch (e) {
    alert("接続テスト失敗: " + e.message);
  }
});
document.getElementById("sySave").addEventListener("click", () => {
  const repo = document.getElementById("syRepo").value.trim();
  const token = document.getElementById("syToken").value.trim();
  if (!repo.includes("/") || !token) { alert("リポジトリ名(ユーザー名/リポジトリ名)とトークンを入力してください。"); return; }
  saveSyncConfig({ repo, token });
  closeSheets();
  toast("同期設定を保存しました");
});

/* ================= データ移行(エクスポート/インポート) ================= */
document.getElementById("btnMenu").addEventListener("click", () => openSheet(document.getElementById("menuSheet")));
document.getElementById("openTodayMenu").addEventListener("click", () => { closeSheets(); openSheet(document.getElementById("todayMenuSheet")); }); // ★M-V13.5
document.getElementById("openOtherMenu").addEventListener("click", () => { closeSheets(); openSheet(document.getElementById("otherMenuSheet")); }); // ★M-V13.5
function buildExportMd() {
  const dump = collectDataDump(); // 同期トークン等は含めない
  const now = new Date();
  const stamp = `${toDateKey(now)} ${String(now.getHours()).padStart(2,"0")}:${String(now.getMinutes()).padStart(2,"0")}`;
  const payload = JSON.stringify({ app: "este-mobile", version: 2, exportedAt: Date.now(), data: dump });
  return [
    "# サロン受付 バックアップ",
    "",
    `- バージョン: ${APP_VERSION}`,
    `- 作成日時: ${stamp}`,
    "- 内容: 予約・出勤・仮押さえ・セラピスト・送信待機・設定(料金/指名種別/顧客属性/割引/オプション/エリア/最短計算)の全データ",
    "",
    "このファイルをアプリの「インポート」で読み込むと復元できます。",
    "下のデータ部分は編集しないでください。",
    "",
    "## データ",
    "",
    "```json",
    payload,
    "```",
    ""
  ].join("\n");
}
document.getElementById("expData").addEventListener("click", () => {
  const blob = new Blob([buildExportMd()], { type: "text/markdown" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `este-backup-${state.dateKey}.md`;
  a.click();
  URL.revokeObjectURL(a.href);
});
document.getElementById("impData").addEventListener("click", () => document.getElementById("impFile").click());
document.getElementById("impFile").addEventListener("change", async e => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const text = await f.text();
    let obj = null;
    // md形式: ```json ブロックを抽出。旧json形式もそのまま受け付ける
    const m = text.match(/```json\s*([\s\S]*?)```/);
    obj = JSON.parse(m ? m[1].trim() : text);
    if (!obj || obj.app !== "este-mobile" || !obj.data) throw new Error("形式が違います");
    if (!confirm("インポートすると同じ項目は上書きされます。実行しますか？")) return;
    for (const [k, v] of Object.entries(obj.data)) {
      if (k === "este.sync" || k === "este.syncState") continue;
      localStorage.setItem(k, v);
    }
    state.therapists = loadTherapists();
    CFG = loadSettings();
    refreshStaffChip();
    reloadDate();
    closeSheets();
    toast("インポートしました");
  } catch (err) {
    alert("インポート失敗: " + err.message);
  }
  e.target.value = "";
});

/* ================= シート共通・トースト ================= */
function openSheet(sheet) {
  document.getElementById("sheetBg").classList.add("open");
  sheet.classList.add("open");
}
function closeSheets() {
  document.getElementById("sheetBg").classList.remove("open");
  document.querySelectorAll(".sheet").forEach(s => s.classList.remove("open"));
}
document.getElementById("sheetBg").addEventListener("click", closeSheets);
document.querySelectorAll(".sheet-close").forEach(b => b.addEventListener("click", closeSheets));

let toastTimer = null;
function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 1800);
}

/* =====================================================================
 * ★V-27: Firestore同期層
 * - V-26の LocalStorage 保存はそのまま残し(端末内データで業務継続)、
 *   保存のたびに差分を Firestore へ1件ずつ送る「橋渡し」方式。
 * - Firestore からの購読(onSnapshot)が端末内データを更新する(正はFirestore側)。
 * - SDK読込・認証に失敗した場合は FB=null のまま「ローカルモード」として
 *   従来通り動き続け、未送信分は este.fbOutbox に溜めて復帰時に送る。
 * ===================================================================== */
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCU4XtWks4h1-EYRRSKwdPe6j5WQ0VY4uE",
  authDomain: "este-mobile-v27.firebaseapp.com",
  projectId: "este-mobile-v27",
  storageBucket: "este-mobile-v27.firebasestorage.app",
  messagingSenderId: "158049682072",
  appId: "1:158049682072:web:3b54dc2f604147979306ed"
};
const FB_SDK_VER = "10.12.5";
let FB = null; // { app, auth, db, F } 接続できた時だけ入る
const fbResCache = new Map();          // date -> Map(id -> 予約) 送信待機の他日付参照用
const fbServerKnownRes = new Map();    // date -> Set(id) サーバーで確認済みの予約id(件数突合せ・移行判定)
const fbKnownTherapistIds = new Set(); // サーバーで確認済みのセラピストid
const fbEnsuredDates = new Set();      // getDocs済みの日付(送信待機参照用)
let fbSnapshotPendingRes = new Set();  // 直近スナップショットで hasPendingWrites だった予約id
let fbFlushing = false;
let fbSeq = 0;

/* ---------- 小物 ---------- */
function cleanObj(o) {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) if (v !== undefined) out[k] = v;
  return out;
}
// Firestoreの予約ドキュメント → V-26形式の予約オブジェクト(V-27追加フィールドを落とす)
function fbStripResDoc(data) {
  const { date, deleted, deletedAt, createdAt, updatedAt, updatedBy, ...rest } = data;
  return rest;
}
function fbResDocData(r, d, isCreate) {
  const data = { ...cleanObj(r), date: d, deleted: false, updatedBy: state.role || "local" };
  if (isCreate) data.createdAt = Date.now();
  return data;
}

/* ---------- 送信待ちキュー(アウトボックス) ---------- */
function loadOutbox() { return LS.get("este.fbOutbox", []); }
// ★V-27.5: 指定コレクションで送信待ち(アウトボックス未送信)のドキュメントID集合。
// スナップショットのマージで、まだサーバーに届いていない端末側の入力をサーバーの古い値で潰さないために使う。
function fbPendingDocIds(col) {
  const s = new Set();
  for (const op of loadOutbox()) if (op.k === "set" && op.col === col && op.id) s.add(op.id);
  return s;
}
function saveOutbox(q) { LS.set("este.fbOutbox", q); }
function fbEnqueue(op) {
  const q = loadOutbox();
  if (op.k === "set") {
    const idx = q.findIndex(o => o.k === "set" && o.col === op.col && o.id === op.id);
    if (idx >= 0) { // 同じドキュメントへの未送信分は最新内容にまとめる
      q[idx] = { ...q[idx], data: { ...q[idx].data, ...op.data } };
      saveOutbox(q);
      refreshPendingIds();
      fbFlush();
      return;
    }
  }
  op.__seq = (++fbSeq) + "-" + Date.now();
  q.push(op);
  saveOutbox(q);
  refreshPendingIds();
  fbFlush();
}
async function fbExecOp(op) {
  const F = FB.F;
  if (op.k === "set") {
    const data = { ...op.data, updatedAt: F.serverTimestamp(), updatedBy: state.role || "local" };
    await F.setDoc(F.doc(FB.db, op.col, op.id), data, { merge: true });
  } else if (op.k === "history") {
    await F.addDoc(F.collection(FB.db, "history"), { ...op.data, at: F.serverTimestamp() });
  }
}
async function fbFlush() {
  if (!FB || fbFlushing) return;
  fbFlushing = true;
  try {
    while (true) {
      const q = loadOutbox();
      if (!q.length) break;
      const op = q[0];
      try { await fbExecOp(op); }
      catch (e) {
        // ★V-27.1: 権限エラー(役割上その端末では送れない送信分)は再送しても通らないため、
        // 先頭で詰まらせずに取り消して次へ進む(例: 受付台に残った移行分の予約送信)。
        if (e && e.code === "permission-denied") {
          console.warn("権限が無いため送信を取り消しました:", op.col || op.k, op.id || "", e);
          const qd = loadOutbox();
          const di = qd.findIndex(o => o.__seq === op.__seq);
          if (di >= 0) { qd.splice(di, 1); saveOutbox(qd); }
          continue;
        }
        console.warn("Firestore送信に失敗(後で再送します):", e); break;
      }
      const q2 = loadOutbox();
      const idx = q2.findIndex(o => o.__seq === op.__seq);
      if (idx >= 0) { q2.splice(idx, 1); saveOutbox(q2); }
    }
  } finally {
    fbFlushing = false;
    refreshPendingIds();
    updateFbStatusUI();
  }
}
// 同期待ち(サーバー未確定)の予約id = スナップショットの未確定分 + 未送信キューの分
function refreshPendingIds() {
  const ids = new Set(fbSnapshotPendingRes);
  for (const op of loadOutbox()) if (op.k === "set" && op.col === "reservations") ids.add(op.id);
  state.pendingResIds = ids;
}

/* ---------- 保存の橋渡し: V-26の save* を包み、差分をFirestoreへ送る ---------- */
function fbDiffReservations(d, prev, next) {
  const prevMap = new Map(prev.map(r => [r.id, r]));
  const nextIds = new Set(next.map(r => r.id));
  for (const r of next) {
    const p = prevMap.get(r.id);
    if (!p) {
      fbEnqueue({ k: "set", col: "reservations", id: r.id, data: fbResDocData(r, d, true) });
      fbEnqueue({ k: "history", data: { reservationId: r.id, date: d, op: "create", role: state.role || "local", data: cleanObj({ ...r }) } });
    } else if (JSON.stringify(p) !== JSON.stringify(r)) {
      fbEnqueue({ k: "set", col: "reservations", id: r.id, data: fbResDocData(r, d, false) });
      fbEnqueue({ k: "history", data: { reservationId: r.id, date: d, op: "update", role: state.role || "local", data: cleanObj({ ...r }) } });
    }
  }
  for (const r of prev) {
    if (nextIds.has(r.id)) continue;
    // 端末内リストから消えた予約は、Firestoreでは物理削除せず論理削除にする(仕様書§3ルール1)
    fbEnqueue({ k: "set", col: "reservations", id: r.id, data: { deleted: true, deletedAt: Date.now() } });
    fbEnqueue({ k: "history", data: { reservationId: r.id, date: d, op: "delete", role: state.role || "local", data: cleanObj({ ...r }) } });
  }
}
const _saveReservations = saveReservations;
saveReservations = function(d, list) {
  const prev = loadReservations(d);
  _saveReservations(d, list);
  fbDiffReservations(d, prev, list);
};
const _saveAttendance = saveAttendance;
saveAttendance = function(d, list) {
  const prev = loadAttendance(d);
  _saveAttendance(d, list);
  const prevMap = new Map(prev.map(a => [a.therapistId, a]));
  const nextIds = new Set(list.map(a => a.therapistId));
  for (const a of list) {
    const p = prevMap.get(a.therapistId);
    if (!p || JSON.stringify(p) !== JSON.stringify(a)) {
      fbEnqueue({ k: "set", col: "attendance", id: `${d}_${a.therapistId}`, data: { ...cleanObj(a), undecided: !!a.undecided, date: d, deleted: false } });
    }
  }
  for (const a of prev) if (!nextIds.has(a.therapistId)) {
    fbEnqueue({ k: "set", col: "attendance", id: `${d}_${a.therapistId}`, data: { deleted: true } });
  }
};
const _saveHolds = saveHolds;
saveHolds = function(d, list) {
  const prev = loadHolds(d);
  _saveHolds(d, list);
  const key = h => `${h.therapistId}_${h.startMin}`;
  const prevMap = new Map(prev.map(h => [key(h), h]));
  const nextKeys = new Set(list.map(key));
  for (const h of list) {
    if (!prevMap.has(key(h))) {
      fbEnqueue({ k: "set", col: "holds", id: `${d}_${key(h)}`, data: { date: d, therapistId: h.therapistId, startMin: h.startMin, deleted: false } });
    }
  }
  for (const h of prev) if (!nextKeys.has(key(h))) {
    fbEnqueue({ k: "set", col: "holds", id: `${d}_${key(h)}`, data: { deleted: true } });
  }
};
const _saveSeisan = saveSeisan;
saveSeisan = function(d, list) {
  const prev = loadSeisan(d);
  _saveSeisan(d, list);
  const prevMap = new Map(prev.map(e => [e.therapistId, e]));
  const nextIds = new Set(list.map(e => e.therapistId));
  for (const e of list) {
    const p = prevMap.get(e.therapistId);
    if (!p || JSON.stringify(p) !== JSON.stringify(e)) {
      fbEnqueue({ k: "set", col: "seisan", id: `${d}_${e.therapistId}`, data: { ...cleanObj(e), date: d, deleted: false } });
    }
  }
  for (const e of prev) if (!nextIds.has(e.therapistId)) {
    fbEnqueue({ k: "set", col: "seisan", id: `${d}_${e.therapistId}`, data: { deleted: true } });
  }
};
const _saveTherapists = saveTherapists;
saveTherapists = function(list) {
  const prev = loadTherapists();
  _saveTherapists(list);
  const prevMap = new Map(prev.map(t => [String(t.id), t]));
  const nextIds = new Set(list.map(t => String(t.id)));
  for (const t of list) {
    const p = prevMap.get(String(t.id));
    if (!p || JSON.stringify(p) !== JSON.stringify(t)) {
      fbEnqueue({ k: "set", col: "therapists", id: String(t.id), data: { ...cleanObj(t), deleted: false } });
    }
  }
  for (const t of prev) if (!nextIds.has(String(t.id))) {
    fbEnqueue({ k: "set", col: "therapists", id: String(t.id), data: { deleted: true } });
  }
};
const _saveSendQueue = saveSendQueue;
saveSendQueue = function(q) {
  const prev = loadSendQueue();
  _saveSendQueue(q);
  for (const [id, e] of Object.entries(q)) {
    if (JSON.stringify(prev[id]) !== JSON.stringify(e)) {
      fbEnqueue({ k: "set", col: "sendQueue", id, data: { date: e.date, customer: !!e.customer, therapist: !!e.therapist, advance: !!e.advance } });
    }
  }
  // 端末内で消えた送信待機はFirestore側では消さない(ルールで削除不可。孤児として警告対象に残る)
};
// 設定類は config コレクションに {value: 元のJSON} で1ドキュメントずつ送る
function fbPushConfig(name, value) {
  fbEnqueue({ k: "set", col: "config", id: name, data: { value } });
}
const _saveSettings = saveSettings;
saveSettings = function(s) { _saveSettings(s); fbPushConfig("settings", s); };
const _savePrices = savePrices;
savePrices = function(p) { _savePrices(p); fbPushConfig("prices", p); };
const _saveDiscounts = saveDiscounts;
saveDiscounts = function(d) { _saveDiscounts(d); fbPushConfig("discounts", d); };
const _saveSnsFormat = saveSnsFormat;
saveSnsFormat = function(f) { _saveSnsFormat(f); fbPushConfig("snsFormat", f); };
const _saveSendFormat = saveSendFormat;
saveSendFormat = function(f) { _saveSendFormat(f); fbPushConfig("sendFormat", f); };
const _saveSeisanFormat = saveSeisanFormat;
saveSeisanFormat = function(f) { _saveSeisanFormat(f); fbPushConfig("seisanFormat", f); };

/* ---------- 表示のフック ---------- */
const _render = render;
render = function() {
  _render();
  updateCountLabel();
};
const _reloadDate = reloadDate;
reloadDate = function() {
  _reloadDate();
  fbSubscribeDate(state.dateKey);
};
// ★V-27 受付・送信専用モードでは予約フォーム自体を開かせない(編集・削除ロック)
const _openReservationForm = openReservationForm;
openReservationForm = function(editId, seed) {
  if (state.role === "reception") {
    alert("受付・送信専用モードでは予約の登録・編集はできません。入力台で操作してください。");
    return;
  }
  return _openReservationForm(editId, seed);
};
const _toggleHold = toggleHold;
toggleHold = function(tid, col) {
  if (state.role === "reception") { toast("受付・送信専用モードでは仮押さえは変更できません"); return; }
  return _toggleHold(tid, col);
};

/* ---------- 同期状態・件数の表示 ---------- */
function updateFbStatusUI() {
  const el = document.getElementById("fbStatus");
  if (!el) return;
  const roleLabel = state.role === "input" ? "入力台" : state.role === "reception" ? "受付台" : state.role === "master" ? "マスター台" : "役割未設定";
  let txt, cls = "fb-status";
  if (state.fbStatus === "connected") txt = `☁ クラウド接続中（${roleLabel}）`;
  else if (state.fbStatus === "local") { txt = `⚠ ローカルモード（未接続・${roleLabel}）`; cls += " local"; }
  else txt = `☁ 接続中…（${roleLabel}）`;
  if (state.pendingResIds.size > 0) txt += `・同期待ち${state.pendingResIds.size}件`;
  el.textContent = txt;
  el.className = cls;
  updateCountLabel();
}
function updateCountLabel() {
  const el = document.getElementById("resCountLabel");
  if (!el) return;
  if (state.countWarning) {
    el.textContent = state.countWarning;
    el.className = "res-count warn";
    return;
  }
  el.className = "res-count";
  el.textContent = `表示日の予約 ${state.reservations.length}件`;
}

/* ---------- 役割モード ---------- */
function applyRoleUI() {
  const isInput = state.role === "input";
  const isReception = state.role === "reception";
  // 入力専用: 送信操作を出さない
  document.getElementById("btnSendQueue").style.display = isInput ? "none" : "";
  for (const id of ["fSendC", "fSendT"]) {
    const chk = document.getElementById(id).closest(".chk");
    if (chk) chk.style.display = isInput ? "none" : "";
  }
  document.getElementById("fCopyTherapist").style.display = isInput ? "none" : "";
  if (isInput) document.getElementById("fCopyMemo").style.display = "none";
  // 受付・送信専用: 編集系の入口を出さない
  for (const id of ["btnAttendance", "btnHandover", "btnAdvance", "openSeisan", "openTherapistMgmt", "openSettings"]) {
    const b = document.getElementById(id);
    if (b) b.style.display = isReception ? "none" : "";
  }
  // ★V-28: 翌日準備はマスター台のみ
  const nextDayBtn = document.getElementById("openNextDayPrep");
  if (nextDayBtn) nextDayBtn.style.display = state.role === "master" ? "" : "none";
  updateFbStatusUI();
}
function setRole(role, name) {
  state.role = role;
  if (name != null) state.deviceName = name;
  LS.set("este.role", role);
  LS.set("este.deviceName", state.deviceName || "");
  if (FB && state.fbUid) {
    const F = FB.F;
    F.setDoc(F.doc(FB.db, "devices", state.fbUid),
      { role, name: state.deviceName || "", updatedAt: F.serverTimestamp() })
      .catch(e => console.warn("役割の保存に失敗:", e));
  }
  applyRoleUI();
}
function openRoleSheet() {
  document.getElementById("roleDeviceName").value = state.deviceName || "";
  document.getElementById("roleInfo").textContent = state.role
    ? `現在の役割: ${state.role === "input" ? "入力専用" : state.role === "reception" ? "受付・送信専用" : "両方できる（マスター）"}`
    : "まだ役割が設定されていません。";
  openSheet(document.getElementById("roleSheet"));
}
document.getElementById("roleInputBtn").addEventListener("click", () => {
  setRole("input", document.getElementById("roleDeviceName").value.trim());
  closeSheets();
  toast("入力専用モードにしました");
});
document.getElementById("roleReceptionBtn").addEventListener("click", () => {
  setRole("reception", document.getElementById("roleDeviceName").value.trim());
  closeSheets();
  toast("受付・送信専用モードにしました");
});
// ★V-27.2: マスター権限(入力も送信も両方できる役割)
document.getElementById("roleMasterBtn").addEventListener("click", () => {
  setRole("master", document.getElementById("roleDeviceName").value.trim());
  closeSheets();
  toast("マスター（両方できる）モードにしました");
});
document.getElementById("openRoleSetting").addEventListener("click", () => { closeSheets(); openRoleSheet(); });

/* ---------- 購読(onSnapshot)とマージ ---------- */
function fbOnReservationsSnapshot(date, snap) {
  const active = [], pending = new Set(), snapIds = new Set();
  let cache = fbResCache.get(date);
  if (!cache) { cache = new Map(); fbResCache.set(date, cache); }
  snap.forEach(docSnap => {
    const data = docSnap.data();
    snapIds.add(docSnap.id);
    if (docSnap.metadata.hasPendingWrites) pending.add(docSnap.id);
    if (data.deleted) { cache.delete(docSnap.id); return; }
    const r = fbStripResDoc(data);
    cache.set(docSnap.id, r);
    active.push(r);
  });
  // 件数突合せ(簡易版): サーバー確定のスナップショットで、論理削除フラグも無く
  // 忽然と消えた予約があれば異常として警告する(物理削除はルールで禁止されているため)
  const known = fbServerKnownRes.get(date) || new Set();
  if (!snap.metadata.fromCache) {
    let vanished = 0;
    for (const id of known) if (!snapIds.has(id)) vanished++;
    state.countWarning = vanished > 0
      ? `⚠ 件数不一致: サーバーから${vanished}件の予約が見えなくなりました。入力台で確認してください`
      : "";
    const nextKnown = new Set(known);
    snapIds.forEach(id => nextKnown.add(id));
    fbServerKnownRes.set(date, nextKnown);
  }
  fbSnapshotPendingRes = pending;
  // 端末内にだけある予約(未送信・V-26からの移行分)は消さずに残し、送信キューへ積む
  const local = loadReservations(date);
  const extras = local.filter(r => !snapIds.has(r.id) && !known.has(r.id));
  // ★V-27.1: 端末内データの移行送信は入力台だけが行う(受付台はルール上書けず、詰まりの原因になる)
  if (state.role === "input" || state.role === "master") for (const r of extras) {
    fbEnqueue({ k: "set", col: "reservations", id: r.id, data: fbResDocData(r, date, true) });
  }
  const merged = [...active, ...extras];
  LS.set(K.reservations(date), merged);
  refreshPendingIds();
  if (date === state.dateKey) {
    state.reservations = merged;
    render();
    refreshSendBadge();
  }
}
/* ★V-27.5: スナップショットは「全置換」せず端末分とマージする。
 * 全置換だと、送信待ちの入力がサーバーの古い値で消えたり、並び順がドキュメントID順に戻ったりする。
 * ルール: 端末側の並び順を維持 / 送信待ちの項目は端末側を優先 / サーバーで削除済みは落とす /
 *         端末にだけある項目は残して移行送信する(入力・マスターのみ) / サーバーにだけある項目は末尾に追加。 */
function fbOnAttendanceSnapshot(date, snap) {
  const serverMap = new Map(), deletedKeys = new Set();
  snap.forEach(ds => {
    const d = ds.data();
    if (d.deleted) { deletedKeys.add(d.therapistId); return; }
    serverMap.set(d.therapistId, { therapistId: d.therapistId, startMin: d.startMin ?? null, endMin: d.endMin ?? null, area: d.area || "", snsSuffix: d.snsSuffix || "", ...(d.undecided && d.startMin == null ? { undecided: true } : {}) });
  });
  const pending = fbPendingDocIds("attendance");
  const canWrite = state.role === "input" || state.role === "master";
  const merged = [], seen = new Set();
  for (const a of loadAttendance(date)) {
    const id = `${date}_${a.therapistId}`;
    seen.add(a.therapistId);
    if (deletedKeys.has(a.therapistId) && !pending.has(id)) continue;
    if (serverMap.has(a.therapistId) && !pending.has(id)) merged.push(serverMap.get(a.therapistId));
    else {
      merged.push(a);
      if (!serverMap.has(a.therapistId) && canWrite) fbEnqueue({ k: "set", col: "attendance", id, data: { ...cleanObj(a), undecided: !!a.undecided, date, deleted: false } });
    }
  }
  for (const [k, v] of serverMap) if (!seen.has(k)) merged.push(v);
  LS.set(K.attendance(date), merged);
  if (date === state.dateKey) reloadDate();
}
function fbOnHoldsSnapshot(date, snap) {
  const keyOf = h => `${h.therapistId}_${h.startMin}`;
  const serverMap = new Map(), deletedKeys = new Set();
  snap.forEach(ds => {
    const d = ds.data();
    const entry = { therapistId: d.therapistId, startMin: d.startMin };
    if (d.deleted) { deletedKeys.add(keyOf(entry)); return; }
    serverMap.set(keyOf(entry), entry);
  });
  const pending = fbPendingDocIds("holds");
  const canWrite = state.role === "input" || state.role === "master";
  const merged = [], seen = new Set();
  for (const h of loadHolds(date)) {
    const id = `${date}_${keyOf(h)}`;
    seen.add(keyOf(h));
    if (deletedKeys.has(keyOf(h)) && !pending.has(id)) continue;
    if (serverMap.has(keyOf(h)) && !pending.has(id)) merged.push(serverMap.get(keyOf(h)));
    else {
      merged.push(h);
      if (!serverMap.has(keyOf(h)) && canWrite) fbEnqueue({ k: "set", col: "holds", id, data: { date, therapistId: h.therapistId, startMin: h.startMin, deleted: false } });
    }
  }
  for (const [k, v] of serverMap) if (!seen.has(k)) merged.push(v);
  LS.set(K.holds(date), merged);
  if (date === state.dateKey) reloadDate();
}
function fbOnSeisanSnapshot(date, snap) {
  const serverMap = new Map(), deletedKeys = new Set();
  snap.forEach(ds => {
    const d = ds.data();
    if (d.deleted) { deletedKeys.add(d.therapistId); return; }
    const { date: _d, deleted: _del, updatedAt: _u, updatedBy: _ub, ...entry } = d;
    serverMap.set(d.therapistId, entry);
  });
  const pending = fbPendingDocIds("seisan");
  const canWrite = state.role === "input" || state.role === "master";
  const merged = [], seen = new Set();
  for (const e of loadSeisan(date)) {
    const id = `${date}_${e.therapistId}`;
    seen.add(e.therapistId);
    if (deletedKeys.has(e.therapistId) && !pending.has(id)) continue; // サーバーで削除された精算は落とす
    if (serverMap.has(e.therapistId) && !pending.has(id)) merged.push(serverMap.get(e.therapistId));
    else {
      merged.push(e); // 送信待ち or 端末にだけある精算は、入力内容と選択順をそのまま保持
      if (!serverMap.has(e.therapistId) && canWrite) fbEnqueue({ k: "set", col: "seisan", id, data: { ...cleanObj(e), date, deleted: false } });
    }
  }
  for (const [k, v] of serverMap) if (!seen.has(k)) merged.push(v);
  LS.set(K.seisan(date), merged);
  if (date === state.dateKey) {
    reloadDate();
    // ★V-27.6: 精算画面を開いている間は、入力中でない場合に限りカード表示も最新化する
    if (seisanPage.classList.contains("open")) {
      const ae = document.activeElement;
      const editing = ae && seisanPage.contains(ae) && /INPUT|SELECT|TEXTAREA/.test(ae.tagName);
      if (!editing) renderSeisanCards();
    }
  }
}
function fbOnTherapistsSnapshot(snap) {
  const active = [], snapIds = new Set();
  snap.forEach(ds => {
    snapIds.add(ds.id);
    const d = ds.data();
    if (d.deleted) return;
    const { deleted: _del, updatedAt: _u, updatedBy: _ub, ...t } = d;
    active.push(t);
  });
  // ★V-27.9: サーバーで確認したID(削除済み含む)まで端末の連番を進め、IDを再発行しない
  const maxSnapId = [...snapIds].reduce((m, id) => Math.max(m, Number(id) || 0), 0);
  if (maxSnapId > (Number(LS.get(K.seq, 0)) || 0)) LS.set(K.seq, maxSnapId);
  const local = loadTherapists();
  // 送信待ちの新規登録は、サーバー未着のスナップショットで消さない
  const pendingTherapistIds = fbPendingDocIds("therapists");
  const extras = local.filter(t => !snapIds.has(String(t.id))
    && (!fbKnownTherapistIds.has(String(t.id)) || pendingTherapistIds.has(String(t.id))));
  if (state.role === "input" || state.role === "master") for (const t of extras) { // ★V-27.1: 移行送信は入力台のみ
    fbEnqueue({ k: "set", col: "therapists", id: String(t.id), data: { ...cleanObj(t), deleted: false } });
  }
  snapIds.forEach(id => fbKnownTherapistIds.add(id));
  const merged = [...active, ...extras];
  LS.set(K.therapists, merged);
  state.therapists = merged;
  render();
}
const FB_CONFIG_KEYS = {
  settings: "este.settings", prices: K.prices, discounts: K.discounts,
  snsFormat: K.snsFormat, sendFormat: K.sendFormat, seisanFormat: K.seisanFormat
};
const FB_CONFIG_NAMES = Object.keys(FB_CONFIG_KEYS);
function fbOnConfigSnapshot(snap) {
  const present = new Set();
  let changed = false;
  snap.forEach(ds => {
    present.add(ds.id);
    const key = FB_CONFIG_KEYS[ds.id];
    if (!key) return;
    const v = ds.data().value;
    if (v !== undefined) { LS.set(key, v); changed = true; }
  });
  // サーバーに無い設定は端末分を初回移行として送る
  for (const name of FB_CONFIG_NAMES) {
    if (present.has(name)) continue;
    const loaders = {
      settings: loadSettings, prices: loadPrices, discounts: loadDiscounts,
      snsFormat: loadSnsFormat, sendFormat: loadSendFormat, seisanFormat: loadSeisanFormat
    };
    fbPushConfig(name, loaders[name]());
  }
  if (changed) { CFG = loadSettings(); render(); }
}
function fbOnSendQueueSnapshot(snap) {
  const q = {};
  snap.forEach(ds => {
    const d = ds.data();
    q[ds.id] = { date: d.date, customer: !!d.customer, therapist: !!d.therapist, ...(d.advance ? { advance: true } : {}) };
  });
  // 端末内にだけある送信待機は消さずに残し、送信キューへ積む
  const local = loadSendQueue();
  for (const [id, e] of Object.entries(local)) {
    if (!(id in q)) {
      q[id] = e;
      fbEnqueue({ k: "set", col: "sendQueue", id, data: { date: e.date, customer: !!e.customer, therapist: !!e.therapist, advance: !!e.advance } });
    }
  }
  LS.set(K.sendQueue, q);
  refreshSendBadge();
  if (document.getElementById("sqSheet").classList.contains("open")) renderSendQueue();
  for (const entry of Object.values(q)) if (entry.date) fbEnsureDateCache(entry.date);
}
// 送信待機が参照する他日付の予約を1回だけ読み、findQueueReservation用キャッシュに入れる
async function fbEnsureDateCache(date) {
  if (!FB || fbEnsuredDates.has(date) || date === state.dateKey) return;
  fbEnsuredDates.add(date);
  try {
    const F = FB.F;
    const snap = await F.getDocs(F.query(F.collection(FB.db, "reservations"), F.where("date", "==", date)));
    const m = new Map();
    snap.forEach(ds => {
      const d = ds.data();
      if (!d.deleted) m.set(ds.id, fbStripResDoc(d));
    });
    fbResCache.set(date, m);
    refreshSendBadge();
    if (document.getElementById("sqSheet").classList.contains("open")) renderSendQueue();
  } catch (e) {
    fbEnsuredDates.delete(date);
    console.warn("他日付の予約取得に失敗:", e);
  }
}
let fbDateSubs = { date: null, unsubs: [] };
function fbSubscribeDate(date) {
  if (!FB) return;
  if (fbDateSubs.date === date) return;
  fbDateSubs.unsubs.forEach(u => { try { u(); } catch {} });
  fbDateSubs = { date, unsubs: [] };
  const F = FB.F, db = FB.db;
  const sub = (col, handler) => {
    const q = F.query(F.collection(db, col), F.where("date", "==", date));
    fbDateSubs.unsubs.push(F.onSnapshot(q,
      snap => handler(date, snap),
      err => console.warn(`購読エラー(${col}):`, err)));
  };
  sub("reservations", fbOnReservationsSnapshot);
  sub("attendance", fbOnAttendanceSnapshot);
  sub("holds", fbOnHoldsSnapshot);
  sub("seisan", fbOnSeisanSnapshot);
}
let fbGlobalStarted = false;
function fbStartGlobalSubscriptions() {
  if (!FB || fbGlobalStarted) return;
  fbGlobalStarted = true;
  const F = FB.F, db = FB.db;
  F.onSnapshot(F.collection(db, "therapists"), fbOnTherapistsSnapshot, err => console.warn("購読エラー(therapists):", err));
  F.onSnapshot(F.collection(db, "config"), fbOnConfigSnapshot, err => console.warn("購読エラー(config):", err));
  F.onSnapshot(F.collection(db, "sendQueue"), fbOnSendQueueSnapshot, err => console.warn("購読エラー(sendQueue):", err));
}

/* ---------- 接続 ---------- */
async function fbSetupDevice() {
  const F = FB.F;
  const ref = F.doc(FB.db, "devices", state.fbUid);
  try {
    const snap = await F.getDoc(ref);
    if (snap.exists()) {
      const d = snap.data();
      if (d.role === "input" || d.role === "reception" || d.role === "master") {
        state.role = d.role;
        LS.set("este.role", d.role);
        if (d.name) { state.deviceName = d.name; LS.set("este.deviceName", d.name); }
      }
    } else if (state.role) {
      await F.setDoc(ref, { role: state.role, name: state.deviceName || "", updatedAt: F.serverTimestamp() });
    }
  } catch (e) { console.warn("端末情報の確認に失敗:", e); }
}
async function fbInit() {
  try {
    const base = `https://www.gstatic.com/firebasejs/${FB_SDK_VER}/`;
    const [appM, authM, fsM] = await Promise.all([
      import(base + "firebase-app.js"),
      import(base + "firebase-auth.js"),
      import(base + "firebase-firestore.js")
    ]);
    const app = appM.initializeApp(FIREBASE_CONFIG);
    const auth = authM.getAuth(app);
    let db;
    try {
      // 永続ローカルキャッシュ(複数タブ対応)を有効化
      db = fsM.initializeFirestore(app, {
        localCache: fsM.persistentLocalCache({ tabManager: fsM.persistentMultipleTabManager() })
      });
    } catch { db = fsM.getFirestore(app); }
    FB = { app, auth, db, F: fsM };
    let user = auth.currentUser;
    if (!user) user = (await authM.signInAnonymously(auth)).user;
    state.fbUid = user.uid;
    state.fbStatus = "connected";
    await fbSetupDevice();
    fbStartGlobalSubscriptions();
    fbSubscribeDate(state.dateKey);
    fbFlush();
  } catch (e) {
    // SDK読込・認証に失敗してもアプリは止めない。従来通り端末内データで動く。
    console.warn("Firebase接続に失敗しました(ローカルモードで継続):", e);
    FB = null;
    state.fbStatus = "local";
  }
  applyRoleUI();
  updateFbStatusUI();
  maybeAutoLoadShift(); // ★V-28.6: 役割・設定が同期で確定した後にも自動反映を確認
}

/* ---------- V-27 起動フック ---------- */
applyRoleUI();
updateFbStatusUI();
refreshPendingIds();
if (!state.role) setTimeout(() => { if (!state.role) openRoleSheet(); }, 800);
window.addEventListener("online", () => fbFlush());
Promise.resolve()
  .then(() => fbInit())
  .catch(() => { state.fbStatus = "local"; updateFbStatusUI(); });

/* ================= 起動 ================= */
state.therapists = loadTherapists();
reloadDate();
// 初期スクロール: 現在時刻付近
setTimeout(() => document.getElementById("btnNow").click(), 50);
// 1分ごとに現在時刻ラインを更新
setInterval(() => { if (!formPage.classList.contains("open")) render(); shiftAutoTick(); }, 60000);
// ★V-28.6: 起動時に翌日シフトの新しい取得分があれば自動反映(マスター台のみ)
setTimeout(maybeAutoLoadShift, 800);

refreshStaffChip();

// クラウド自動受信(設定済み端末のみ・オフライン時はスキップ)
setTimeout(autoReceive, 300);

// バージョン表示
{
  const v = document.getElementById("verLabel");
  if (v) v.textContent = APP_VERSION;
}

// Service Worker 登録(オフライン対応)+新バージョン検知
// ★V-26: アプリが前面に戻った時にも更新確認を行う(ホーム画面アプリは開き直さないと確認されないため)
let swReg = null, lastSwCheck = 0;
function checkForUpdate() {
  if (!swReg) return;
  const now = Date.now();
  if (now - lastSwCheck < 30000) return; // 30秒以内の連続確認は省略
  lastSwCheck = now;
  swReg.update().catch(() => {});        // オフライン時などは何もしない
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkForUpdate();
});
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).then(reg => {
    swReg = reg;
    function watch(worker) {
      worker.addEventListener("statechange", () => {
        // 既存ページを制御中に新SWがinstalled = 新バージョンあり
        if (worker.state === "installed" && navigator.serviceWorker.controller) {
          showUpdateBanner(worker);
        }
      });
    }
    if (reg.waiting && navigator.serviceWorker.controller) showUpdateBanner(reg.waiting);
    if (reg.installing) watch(reg.installing);
    reg.addEventListener("updatefound", () => { if (reg.installing) watch(reg.installing); });
  }).catch(() => {});
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });
}
function showUpdateBanner(worker) {
  const el = document.getElementById("updBanner");
  el.style.display = "flex";
  document.getElementById("updBtn").onclick = () => {
    worker.postMessage({ type: "SKIP_WAITING" });
  };
}

} // end browser block
