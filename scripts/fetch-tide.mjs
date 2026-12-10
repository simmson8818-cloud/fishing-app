// 공공데이터포털 조석예보(고,저조) -> data/tide.json
// 실행: DATA_GO_KR_KEY=... node scripts/fetch-tide.mjs
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASE = "https://apis.data.go.kr/1192136/tideFcstHghLw/GetTideFcstHghLwApiService";
const DAYS = 7;

let KEY = process.env.DATA_GO_KR_KEY;
if (!KEY) {
  console.error("DATA_GO_KR_KEY 가 설정되어 있지 않습니다.");
  process.exit(1);
}
if (KEY.includes("%")) KEY = decodeURIComponent(KEY); // 인코딩된 키를 넣었어도 동작하게

const pad = (n) => String(n).padStart(2, "0");

// 한국시간 기준 오늘부터 7일
function kstDates(n) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date()); // YYYY-MM-DD
  const [y, m, d] = parts.split("-").map(Number);
  const out = [];
  for (let i = 0; i < n; i++) {
    const dt = new Date(Date.UTC(y, m - 1, d + i));
    out.push(`${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`);
  }
  return out;
}

// 응답 구조가 {response:{header,body}} 이든 {header,body} 이든 처리하고,
// 그래도 못 찾으면 JSON 안에서 객체 배열을 찾아서 사용
function findItems(json) {
  const root = json?.response ?? json;
  const items = root?.body?.items;
  if (items) {
    const it = items.item ?? items;
    const arr = Array.isArray(it) ? it : it && typeof it === "object" ? [it] : [];
    if (arr.length) return arr;
  }
  const found = deepFindArray(json);
  return found ?? [];
}

function deepFindArray(v, depth = 0) {
  if (depth > 6 || v == null || typeof v !== "object") return null;
  if (Array.isArray(v)) {
    if (v.length && v.every((x) => x && typeof x === "object" && !Array.isArray(x))) return v;
    return null;
  }
  for (const val of Object.values(v)) {
    const r = deepFindArray(val, depth + 1);
    if (r) return r;
  }
  return null;
}

// 날짜시간 -> {date:"YYYY-MM-DD", time:"HH:MM"}
function parseDateTime(item) {
  const prefer = ["predcDt", "tpDt", "dateTime", "datetime", "tideTime"];
  const candidates = [...prefer.map((k) => item[k]), ...Object.values(item)];
  for (const v of candidates) {
    if (typeof v !== "string") continue;
    let m = v.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
    if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}` };
    m = v.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
    if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}` };
  }
  return null;
}

function parseHeight(item) {
  const prefer = ["tdlvHgt", "predcTdlvVl", "tdlvVl", "hghLwHgt", "height", "tideLevel"];
  for (const k of prefer) {
    const n = Number(item[k]);
    if (item[k] !== undefined && item[k] !== "" && Number.isFinite(n)) return n;
  }
  for (const [k, v] of Object.entries(item)) {
    if (/hgt|hght|height|lvl|vl$/i.test(k) && v !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

// extrSe: 1·3 = 만조, 2·4 = 간조
function parseType(item) {
  const s = String(item.extrSe ?? "").trim();
  if (s === "1" || s === "3") return "high";
  if (s === "2" || s === "4") return "low";
  return null;
}

async function fetchDay(code, ymd) {
  const url = new URL(BASE);
  url.searchParams.set("serviceKey", KEY);
  url.searchParams.set("type", "json");
  url.searchParams.set("obsCode", code);
  url.searchParams.set("reqDate", ymd.replaceAll("-", ""));
  url.searchParams.set("numOfRows", "20");
  url.searchParams.set("pageNo", "1");

  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url);
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      let json;
      try { json = JSON.parse(text); }
      catch { throw new Error(`JSON이 아닌 응답: ${text.slice(0, 300)}`); }
      const header = (json?.response ?? json)?.header;
      const code0 = header?.resultCode;
      if (code0 && code0 !== "00" && code0 !== "0") {
        throw new Error(`API 오류 ${code0}: ${header.resultMsg}`);
      }
      json.__raw = text;
      return json;
    } catch (e) {
      lastErr = e;
      console.warn(`[${code} ${ymd}] 시도 ${attempt}/3 실패: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw lastErr;
}

const stations = JSON.parse(await readFile(join(ROOT, "scripts/stations.json"), "utf8"));
const dates = kstDates(DAYS);
const result = { updatedAt: new Date().toISOString(), stations: [] };

for (const st of stations) {
  const byDate = new Map(dates.map((d) => [d, []]));
  for (const d of dates) {
    const json = await fetchDay(st.code, d);
    const items = findItems(json);
    if (items.length === 0) {
      console.warn(`[${st.code} ${d}] 응답에 항목이 없습니다. 원본 응답: ${String(json.__raw).slice(0, 800)}`);
      continue;
    }
    for (const item of items) {
      const dt = parseDateTime(item);
      const type = parseType(item);
      const height = parseHeight(item);
      if (!dt || !type) {
        console.warn("해석 불가 항목:", JSON.stringify(item));
        continue;
      }
      if (byDate.has(dt.date)) byDate.get(dt.date).push({ time: dt.time, type, height });
    }
  }
  const days = dates.map((date) => {
    const events = byDate.get(date);
    // 중복 제거 + 시간순 정렬
    const seen = new Set();
    const uniq = events.filter((e) => {
      const k = `${e.time}-${e.type}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).sort((a, b) => a.time.localeCompare(b.time));
    return { date, events: uniq };
  });
  const total = days.reduce((n, d) => n + d.events.length, 0);
  if (total === 0) {
    console.error(`[${st.code}] 데이터를 하나도 얻지 못했습니다. 기존 tide.json 은 유지합니다.`);
    process.exit(1);
  }
  result.stations.push({ code: st.code, name: st.name, days });
}

await mkdir(join(ROOT, "data"), { recursive: true });
await writeFile(join(ROOT, "data/tide.json"), JSON.stringify(result, null, 2) + "\n");
console.log(`저장 완료: ${result.stations.length}개 지점, ${dates[0]} ~ ${dates[dates.length - 1]}`);
