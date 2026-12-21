'use strict';
/* 우리 집 시계 — 가족 얼굴마다 다른 일정을 보여 주는 설치형 웹(PWA)
 * 얼굴: face-api(검출+랜드마크) → ArcFace 정렬 → glintr100(int8) ONNX 임베딩
 * 모든 얼굴 데이터는 이 기기(IndexedDB)에만 저장됩니다. */

const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rnd = (a, b) => a + Math.random() * (b - a);

/* ---------- 저장소 (IndexedDB) ---------- */
const DB = (() => {
  let db;
  const open = () => new Promise((res, rej) => {
    if (db) return res(db);
    const r = indexedDB.open('homeclock', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => { db = r.result; res(db); };
    r.onerror = () => rej(r.error);
  });
  const tx = async (mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction('kv', mode);
      const rq = fn(t.objectStore('kv'));
      t.oncomplete = () => res(rq && rq.result);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  };
  return {
    get: k => tx('readonly', s => s.get(k)),
    set: (k, v) => tx('readwrite', s => s.put(v, k)),
    del: k => tx('readwrite', s => s.delete(k)),
  };
})();

/* ---------- 상태 ---------- */
const DEF = {
  scriptUrl: '', scriptKey: '', days: 7,
  lat: null, lon: null, locName: '',
  cameraOn: false, thr: 0.38, margin: 0.04, minFace: 0.2, lostSec: 8,
  shift: true, idleMin: 15, nightOn: true, nightStart: '23:00', nightEnd: '06:00',
  scale: 1, h12: true, pinHash: '', commonCals: [],
};
let cfg = { ...DEF };
let people = [];                      // {id,name,calIds[],samples:[Float32Array]}
const S = {
  cals: [], events: [], wx: null, active: null,
  lastActivity: Date.now(), wakeUntil: 0, presenceAt: 0,
  liveText: '', enrolling: false, eventsErr: '', eventsAt: 0,
};
const saveCfg = () => DB.set('cfg', cfg);
const savePeople = () => DB.set('people', people);

/* ---------- 시계·날짜 ---------- */
function lunarStr(d) {
  try {
    const p = new Intl.DateTimeFormat('ko-KR-u-ca-chinese', { month: 'numeric', day: 'numeric' }).formatToParts(d);
    const m = (p.find(x => x.type === 'month') || {}).value, dd = (p.find(x => x.type === 'day') || {}).value;
    return m && dd ? `음력 ${String(m).replace('월', '')}.${dd}` : '';
  } catch { return ''; }
}
function timeParts(d) {
  const mm = pad(d.getMinutes());
  if (cfg.h12) { const h = d.getHours(); return { hm: `${h % 12 || 12}:${mm}`, ap: h < 12 ? '오전' : '오후' }; }
  return { hm: `${pad(d.getHours())}:${mm}`, ap: '' };
}
let lastMinuteKey = '';
function tickClock() {
  const d = new Date();
  const key = `${d.getFullYear()}${d.getMonth()}${d.getDate()}${d.getHours()}${d.getMinutes()}${cfg.h12}`;
  if (key !== lastMinuteKey) {
    lastMinuteKey = key;
    const t = timeParts(d);
    $('#hm').textContent = t.hm; $('#ampm').textContent = t.ap;
    const dl = d.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'long' });
    $('#dateLine').textContent = dl; $('#lunar').textContent = lunarStr(d);
    $('#calmTime').textContent = `${t.ap ? t.ap + ' ' : ''}${t.hm}`;
    $('#calmDate').textContent = dl;
    if (d.getMinutes() === 0 || !S._renderedDay || S._renderedDay !== d.getDate()) { S._renderedDay = d.getDate(); renderView(false); }
  }
  evalMode();
}

/* ---------- 번인 방지: 이동 · 한가할 때/야간 절전 화면 ---------- */
let dx = 0, dy = 0;
function drift() {
  const st = $('#stage');
  if (!cfg.shift) { st.style.transform = ''; return; }
  const m = Math.min(innerWidth, innerHeight) * 0.022;
  dx = clamp(dx + rnd(-1, 1) * m * 0.7, -m, m);
  dy = clamp(dy + rnd(-1, 1) * m * 0.7, -m, m);
  st.style.transform = `translate(${dx.toFixed(1)}px,${dy.toFixed(1)}px)`;
}
function roamCalm() {
  const b = $('#calmBox');
  b.classList.add('hide');
  setTimeout(() => {
    b.style.left = rnd(6, 52) + '%'; b.style.top = rnd(10, 68) + '%';
    b.classList.remove('hide');
  }, 1700);
}
function inNight(d) {
  const [a1, a2] = cfg.nightStart.split(':').map(Number), [b1, b2] = cfg.nightEnd.split(':').map(Number);
  const m = d.getHours() * 60 + d.getMinutes(), s = a1 * 60 + a2, e = b1 * 60 + b2;
  return s <= e ? (m >= s && m < e) : (m >= s || m < e);
}
function presenceWorks() { return Cam.ok && F.ready && Date.now() - S.presenceAt < 10000; }
function evalMode() {
  const now = Date.now();
  const night = cfg.nightOn && inNight(new Date());
  const idle = presenceWorks() && cfg.idleMin > 0 && now - S.lastActivity > cfg.idleMin * 60000;
  const calm = !(now < S.wakeUntil) && (night || idle) && !S.enrolling && $('#settings').hidden;
  document.body.classList.toggle('calm', calm);
}
function wake(sec) {
  S.lastActivity = Date.now();
  S.wakeUntil = Math.max(S.wakeUntil, Date.now() + sec * 1000);
  evalMode();
}

/* ---------- 날씨 · 미세먼지 (Open-Meteo, 키 불필요) ---------- */
const WMO = { 0: '맑음', 1: '대체로 맑음', 2: '구름 조금', 3: '흐림', 45: '안개', 48: '안개', 51: '이슬비', 53: '이슬비', 55: '이슬비', 56: '언 이슬비', 57: '언 이슬비',
  61: '비', 63: '비', 65: '강한 비', 66: '언 비', 67: '언 비', 71: '눈', 73: '눈', 75: '강한 눈', 77: '싸락눈', 80: '소나기', 81: '소나기', 82: '강한 소나기', 85: '눈 소나기', 86: '눈 소나기', 95: '뇌우', 96: '뇌우', 99: '뇌우' };
const dustGrade = (v, cuts) => v == null ? 0 : v <= cuts[0] ? 1 : v <= cuts[1] ? 2 : v <= cuts[2] ? 3 : 4;
const GL = ['', '좋음', '보통', '나쁨', '매우 나쁨'];
function place() { return { lat: cfg.lat ?? 37.5665, lon: cfg.lon ?? 126.978 }; }
async function loadWeather() {
  const { lat, lon } = place();
  try {
    const [a, b] = await Promise.allSettled([
      fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=1`).then(r => r.json()),
      fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=pm10,pm2_5&timezone=auto`).then(r => r.json()),
    ]);
    if (a.status !== 'fulfilled' || !a.value.current) throw new Error('weather');
    const w = a.value, air = b.status === 'fulfilled' ? b.value.current : null;
    S.wx = { at: Date.now(), t: w.current.temperature_2m, feel: w.current.apparent_temperature, code: w.current.weather_code,
      hi: w.daily.temperature_2m_max[0], lo: w.daily.temperature_2m_min[0], pop: w.daily.precipitation_probability_max[0],
      pm10: air?.pm10 ?? null, pm25: air?.pm2_5 ?? null };
    try { localStorage.setItem('wx', JSON.stringify(S.wx)); } catch {}
    renderWeather(); return true;
  } catch { renderWeather(); return false; }
}
function tipFor(w) {
  const g25 = dustGrade(w.pm25, [15, 35, 75]), g10 = dustGrade(w.pm10, [30, 80, 150]);
  if ([95, 96, 99].includes(w.code)) return '천둥번개가 쳐요 · 밖은 조심하세요';
  if ([71, 73, 75, 77, 85, 86].includes(w.code)) return '눈이 와요 · 길이 미끄러워요';
  if (w.pop >= 60 || [61, 63, 65, 66, 67, 80, 81, 82].includes(w.code)) return '우산을 챙기세요';
  if (Math.max(g25, g10) >= 3) return '미세먼지가 나빠요 · 마스크를 쓰세요';
  if (w.feel <= -5) return '아주 추워요 · 따뜻하게 입으세요';
  if (w.feel <= 3) return '쌀쌀해요 · 겉옷을 챙기세요';
  if (w.feel >= 31) return '무더워요 · 물을 자주 드세요';
  return '';
}
function renderWeather() {
  const box = $('#wx'), w = S.wx;
  if (!w) { box.classList.add('off'); return; }
  box.classList.remove('off');
  box.classList.toggle('stale', Date.now() - w.at > 3 * 3600e3);
  $('#wxMain').innerHTML = `${Math.round(w.t)}°<small>${esc(WMO[w.code] || '')}</small>`;
  const g25 = dustGrade(w.pm25, [15, 35, 75]), g10 = dustGrade(w.pm10, [30, 80, 150]);
  let sub = `<span>최고 ${Math.round(w.hi)}° · 최저 ${Math.round(w.lo)}°</span>`;
  if (w.pop != null && w.pop >= 30) sub += `<span>강수 ${w.pop}%</span>`;
  if (g10) sub += `<b class="g${g10}">미세 ${GL[g10]}</b>`;
  if (g25) sub += `<b class="g${g25}">초미세 ${GL[g25]}</b>`;
  $('#wxSub').innerHTML = sub;
  $('#wxTip').textContent = tipFor(w);
}

/* ---------- 일정 (Google Apps Script 중계) ---------- */
async function api(action, params = {}) {
  if (!cfg.scriptUrl) throw new Error('일정 연결 주소가 비어 있어요');
  const u = new URL(cfg.scriptUrl);
  u.searchParams.set('action', action); u.searchParams.set('key', cfg.scriptKey);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u.toString(), { redirect: 'follow' });
  if (!r.ok) throw new Error('서버 응답 ' + r.status);
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}
async function fetchCalendars() {
  const j = await api('calendars');
  S.cals = j.calendars || [];
  await DB.set('cals', S.cals);
  return S.cals;
}
const localDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
function normEvents(list) {
  const out = [];
  for (const e of list) {
    if (e.allDay) {
      const s = localDate(e.startDate), en = localDate(e.endDate);
      out.push({ calId: e.calId, title: e.title, allDay: true, start: s.getTime(), end: en.getTime(), loc: e.loc || '' });
    } else out.push({ calId: e.calId, title: e.title, allDay: false, start: e.start, end: e.end, loc: e.loc || '' });
  }
  return out;
}
function allSelectedCals() {
  return [...new Set([...(cfg.commonCals || []), ...people.flatMap(p => p.calIds || [])])];
}
async function refreshEvents() {
  if (!cfg.scriptUrl) { S.eventsErr = ''; renderView(false); return; }
  const ids = allSelectedCals();
  if (!ids.length) { S.events = []; S.eventsErr = ''; renderView(false); return; }
  try {
    const from = new Date(); from.setHours(0, 0, 0, 0);
    const to = new Date(from.getTime() + (cfg.days + 1) * 86400e3);
    const j = await api('events', { ids: ids.join('|'), from: from.getTime(), to: to.getTime() });
    S.events = normEvents(j.events || []); S.eventsErr = ''; S.eventsAt = Date.now();
    DB.set('events', S.events);
  } catch (e) { S.eventsErr = e.message || String(e); }
  renderView(false);
}
const calColor = id => (S.cals.find(c => c.id === id) || {}).color || '#8a7f66';

function viewIds() {
  const p = people.find(x => x.id === S.active);
  return { p, ids: p ? (p.calIds || []) : (cfg.commonCals || []) };
}
function dayLabel(d) {
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const diff = Math.round((d - t) / 86400e3);
  const base = d.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'short' });
  return diff === 0 ? `오늘 · ${base}` : diff === 1 ? `내일 · ${base}` : base;
}
function timeLabel(e) {
  if (e.allDay) return '종일';
  const d = new Date(e.start);
  if (cfg.h12) { const h = d.getHours(); return `${h < 12 ? '오전' : '오후'} ${h % 12 || 12}:${pad(d.getMinutes())}`; }
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function renderView(animate) {
  const apply = () => {
    const { p, ids } = viewIds();
    $('#whoName').innerHTML = p ? `${esc(p.name)}<em>님</em>` : '우리 가족';
    $('#whoSub').textContent = p ? '의 일정' : '오늘의 일정';
    const ag = $('#agenda');
    if (!cfg.scriptUrl) { ag.innerHTML = `<div class="empty">설정에서 구글 캘린더를 연결하면<br>여기에 일정이 나타나요.</div>`; return; }
    if (!ids.length) { ag.innerHTML = `<div class="empty">${p ? '이 사람이' : '기본 화면에'} 보여 줄 캘린더를<br>설정에서 골라 주세요.</div>`; return; }
    const set = new Set(ids), now = Date.now();
    const t0 = new Date(); t0.setHours(0, 0, 0, 0);
    const horizon = t0.getTime() + cfg.days * 86400e3;
    const items = [];
    for (const e of S.events) {
      if (!set.has(e.calId)) continue;
      if (e.allDay) {
        for (let d = new Date(e.start); d < e.end; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
          if (d.getTime() >= t0.getTime() && d.getTime() < horizon) items.push({ day: d.getTime(), sort: d.getTime(), e });
        }
      } else if (e.end > now && e.start < horizon) {
        const d = new Date(e.start); d.setHours(0, 0, 0, 0);
        const dayKey = Math.max(d.getTime(), t0.getTime());
        items.push({ day: dayKey, sort: e.start, e });
      }
    }
    items.sort((a, b) => a.day - b.day || (a.e.allDay ? -1 : 0) - (b.e.allDay ? -1 : 0) || a.sort - b.sort);
    if (!items.length) { ag.innerHTML = `<div class="empty">${cfg.days}일 안에 예정된 일정이 없어요.<br>편안한 하루 보내세요.</div>`; return; }
    let html = '', cur = null;
    for (const it of items.slice(0, 60)) {
      if (it.day !== cur) { cur = it.day; html += `<div class="dayh">${esc(dayLabel(new Date(it.day)))}</div>`; }
      html += `<div class="ev"><span class="t">${esc(timeLabel(it.e))}</span><span class="n"><i style="background:${esc(calColor(it.e.calId))}"></i>${esc(it.e.title || '(제목 없음)')}${it.e.loc ? `<span class="p">${esc(it.e.loc)}</span>` : ''}</span></div>`;
    }
    ag.innerHTML = html;
  };
  if (!animate) return apply();
  const ag = $('#agenda'); ag.classList.add('swap');
  setTimeout(() => { apply(); ag.classList.remove('swap'); }, 420);
}

function setActive(id, why) {
  if (S.active === id) return;
  S.active = id;
  renderView(true);
  const p = people.find(x => x.id === id);
  if (p) toast(`${p.name}님, 안녕하세요`);
}

/* ---------- 카메라 ---------- */
const Cam = { stream: null, ok: false, video: $('#cam'), err: '' };
async function startCamera() {
  if (Cam.stream) return true;
  try {
    Cam.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
    Cam.video.srcObject = Cam.stream;
    await Cam.video.play();
    Cam.ok = true; Cam.err = '';
    Cam.stream.getVideoTracks()[0].addEventListener('ended', () => { Cam.ok = false; Cam.stream = null; });
    return true;
  } catch (e) { Cam.ok = false; Cam.stream = null; Cam.err = e.name + ': ' + e.message; return false; }
}
function stopCamera() {
  if (Cam.stream) Cam.stream.getTracks().forEach(t => t.stop());
  Cam.stream = null; Cam.ok = false; Cam.video.srcObject = null;
}

/* ---------- 얼굴 인식 엔진 ---------- */
const F = { ready: false, loading: null };
const O = { sess: null, loading: null, err: '' };
async function initFace() {
  if (F.ready) return true;
  if (!F.loading) F.loading = (async () => {
    await faceapi.nets.tinyFaceDetector.loadFromUri('models');
    await faceapi.nets.faceLandmark68TinyNet.loadFromUri('models');
    F.ready = true;
  })().catch(e => { F.loading = null; throw e; });
  await F.loading; return true;
}
async function initOrt() {
  if (O.sess) return true;
  if (!O.loading) O.loading = (async () => {
    const buf = await DB.get('model');
    if (!buf) { O.err = '모델 파일이 아직 없어요'; return false; }
    ort.env.wasm.wasmPaths = new URL('lib/', location.href).href;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
    O.sess = await ort.InferenceSession.create(new Uint8Array(buf), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    O.inName = O.sess.inputNames[0]; O.outName = O.sess.outputNames[0]; O.err = '';
    return true;
  })().catch(e => { O.loading = null; O.err = e.message || String(e); return false; });
  return O.loading;
}
async function importModel(file) {
  if (!file || file.size < 1e6) throw new Error('올바른 모델 파일이 아니에요');
  const buf = await file.arrayBuffer();
  await DB.set('model', buf);
  O.sess = null; O.loading = null;
  const ok = await initOrt();
  if (!ok) throw new Error(O.err || '모델을 읽지 못했어요');
}

const DET = () => new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.4 });
/* 검출과 정렬이 같은 순간의 화면을 쓰도록, 먼저 프레임을 복사해 둡니다(움직이는 사람 대응) */
function snap() {
  const v = Cam.video;
  if (!v.videoWidth) return null;
  const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  return c;
}
async function detectFaces(withLm) {
  const c = snap();
  if (!c) return [];
  let t = faceapi.detectAllFaces(c, DET());
  if (withLm) t = t.withFaceLandmarks(true);
  const r = await t;
  const arr = (withLm ? r : r.map(d => ({ detection: d }))).map(x => ({ box: x.detection.box, score: x.detection.score, lm: x.landmarks, src: c }));
  arr.sort((a, b) => b.box.height - a.box.height);
  return arr;
}
/* ArcFace 112x112 정렬 (좌안·우안·코·좌입꼬리·우입꼬리) */
const TPL = [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]];
const alignCanvas = document.createElement('canvas'); alignCanvas.width = alignCanvas.height = 112;
const actx = alignCanvas.getContext('2d', { willReadFrequently: true });
function mean(pts) { return [pts.reduce((a, p) => a + p.x, 0) / pts.length, pts.reduce((a, p) => a + p.y, 0) / pts.length]; }
function fivePoints(lm) {
  const p = lm.positions;
  return [mean(p.slice(36, 42)), mean(p.slice(42, 48)), [p[30].x, p[30].y], [p[48].x, p[48].y], [p[54].x, p[54].y]];
}
function similarity(src, dst) {
  const n = src.length;
  const ms = [0, 0], md = [0, 0];
  for (let i = 0; i < n; i++) { ms[0] += src[i][0] / n; ms[1] += src[i][1] / n; md[0] += dst[i][0] / n; md[1] += dst[i][1] / n; }
  let num1 = 0, num2 = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const sx = src[i][0] - ms[0], sy = src[i][1] - ms[1], tx = dst[i][0] - md[0], ty = dst[i][1] - md[1];
    num1 += sx * tx + sy * ty; num2 += sx * ty - sy * tx; den += sx * sx + sy * sy;
  }
  const a = num1 / den, b = num2 / den;
  return { a, b, e: md[0] - (a * ms[0] - b * ms[1]), f: md[1] - (b * ms[0] + a * ms[1]) };
}
function alignFace(lm, src) {
  const m = similarity(fivePoints(lm), TPL);
  actx.setTransform(1, 0, 0, 1, 0, 0);
  actx.fillStyle = '#000'; actx.fillRect(0, 0, 112, 112);
  actx.setTransform(m.a, m.b, -m.b, m.a, m.e, m.f);
  actx.drawImage(src, 0, 0);
  actx.setTransform(1, 0, 0, 1, 0, 0);
  return alignCanvas;
}
async function embedAligned(c) {
  const d = actx.getImageData(0, 0, 112, 112).data, n = 112 * 112, f = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) { f[i] = (d[i * 4] - 127.5) / 127.5; f[n + i] = (d[i * 4 + 1] - 127.5) / 127.5; f[2 * n + i] = (d[i * 4 + 2] - 127.5) / 127.5; }
  const out = await O.sess.run({ [O.inName]: new ort.Tensor('float32', f, [1, 3, 112, 112]) });
  const e = Float32Array.from(out[O.outName].data);
  let s = 0; for (const x of e) s += x * x; s = Math.sqrt(s) || 1;
  for (let i = 0; i < e.length; i++) e[i] /= s;
  return e;
}
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
function match(e) {
  const rows = people.filter(p => p.samples.length).map(p => {
    const s = p.samples.map(v => dot(e, v)).sort((a, b) => b - a), k = Math.min(3, s.length);
    return { id: p.id, name: p.name, score: s.slice(0, k).reduce((a, b) => a + b, 0) / k };
  }).sort((a, b) => b.score - a.score);
  const b = rows[0], s2 = rows[1];
  if (!b) return { id: null, score: 0, name: '' };
  const ok = b.score >= cfg.thr && (!s2 || b.score - s2.score >= cfg.margin);
  return { id: ok ? b.id : null, score: b.score, name: b.name, second: s2 ? s2.score : null, secondName: s2 ? s2.name : '' };
}

/* 상시 인식 루프 */
const R = { busy: false, votes: [], lastFace: 0, lastRecog: 0, timer: null };
async function loop() {
  clearTimeout(R.timer);
  let wait = 700;
  try {
    if (cfg.cameraOn && Cam.ok && F.ready && !S.enrolling && document.visibilityState === 'visible') {
      const calm = document.body.classList.contains('calm');
      wait = calm ? 1300 : 650;
      const faces = await detectFaces(false);
      S.presenceAt = Date.now();
      const vh = Cam.video.videoHeight || 480;
      const big = faces.filter(f => f.box.height / vh >= cfg.minFace * 0.7);
      const now = Date.now();
      if (big.length) {
        R.lastFace = now; wait = calm ? 900 : 450;
        S.lastActivity = now;
        if (document.body.classList.contains('calm') && cfg.nightOn && inNight(new Date())) wake(30);
        const f = faces[0], ratio = f.box.height / vh;
        S.liveText = `얼굴 ${faces.length}개 · 크기 ${(ratio * 100).toFixed(0)}% (필요 ${(cfg.minFace * 100).toFixed(0)}%+)`;
        const need = !S.active || now - R.lastRecog > 15000;
        if (O.sess && people.some(p => p.samples.length) && ratio >= cfg.minFace && need && !R.busy) {
          R.busy = true;
          try {
            const full = await detectFaces(true);
            if (full[0]) {
              const e = await embedAligned(alignFace(full[0].lm, full[0].src));
              const m = match(e);
              R.lastRecog = Date.now();
              R.votes.push(m.id); if (R.votes.length > 3) R.votes.shift();
              S.liveText += `\n최고 ${m.name || '-'} ${m.score.toFixed(3)}` + (m.second != null ? ` · 2위 ${m.secondName} ${m.second.toFixed(3)}` : '') + `\n판정 ${m.id ? '✔ ' + m.name : '미확인(손님)'} · 기준 ${cfg.thr}`;
              const cnt = {}; R.votes.forEach(v => cnt[v] = (cnt[v] || 0) + 1);
              const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
              if (top && top[1] >= 2) setActive(top[0] === 'null' ? null : top[0]);
              else if (!S.active && R.votes.length >= 2 && R.votes.every(v => v === null)) setActive(null);
            }
          } finally { R.busy = false; }
        }
      } else {
        S.liveText = '얼굴이 보이지 않아요';
        if (S.active && now - R.lastFace > cfg.lostSec * 1000) { setActive(null); R.votes = []; }
        else if (!S.active && now - R.lastFace > cfg.lostSec * 1000) R.votes = [];
      }
    }
  } catch (e) { S.liveText = '오류: ' + (e.message || e); }
  R.timer = setTimeout(loop, wait);
}
async function applyCamera() {
  if (cfg.cameraOn) {
    const ok = await startCamera();
    if (!ok) { toast('카메라를 켤 수 없어요 · 권한을 확인해 주세요'); return; }
    try { await initFace(); } catch (e) { toast('얼굴 검출 모델을 불러오지 못했어요'); }
    initOrt();
    loop();
  } else { stopCamera(); S.active = null; renderView(true); }
}

/* ---------- 얼굴 등록 ---------- */
async function enroll(pid) {
  const p = people.find(x => x.id === pid); if (!p) return;
  if (!(await initOrt())) { toast('먼저 얼굴 인식 모델 파일을 선택해 주세요'); return; }
  if (!(await startCamera())) { toast('카메라를 켤 수 없어요 · 권한을 확인해 주세요'); return; }
  try { await initFace(); } catch { toast('얼굴 검출 모델을 불러오지 못했어요'); return; }
  S.enrolling = true;
  const steps = [['정면을 봐 주세요', 3], ['고개를 살짝 왼쪽으로', 2], ['고개를 살짝 오른쪽으로', 2], ['살짝 웃어 주세요', 2], ['편한 표정으로 한 번 더', 1]];
  const total = steps.reduce((a, s) => a + s[1], 0);
  const md = $('#modal'); md.hidden = false;
  md.innerHTML = `<div class="enr"><video id="ev" playsinline muted autoplay></video><div class="msg" id="em">준비 중…</div><div class="sub" id="es">얼굴이 화면 가운데 크게 보이게 해 주세요</div><div class="bar"><div id="eb"></div></div><button class="btn" id="ec">취소</button></div>`;
  const ev = $('#ev'); ev.srcObject = Cam.stream;
  let cancelled = false; $('#ec').onclick = () => { cancelled = true; };
  const got = []; let si = 0, k = 0;
  await sleep(900);
  while (!cancelled && got.length < total) {
    const [msg, n] = steps[si];
    $('#em').textContent = msg;
    const fs = await detectFaces(true).catch(() => []);
    const f = fs[0], vh = Cam.video.videoHeight || 480;
    if (!f) { $('#es').textContent = '얼굴이 보이지 않아요'; await sleep(500); continue; }
    if (fs.length > 1 && fs[1].box.height > f.box.height * 0.6) { $('#es').textContent = '한 명씩 등록해 주세요'; await sleep(500); continue; }
    if (f.box.height / vh < 0.22) { $('#es').textContent = '조금 더 가까이 와 주세요'; await sleep(500); continue; }
    got.push(await embedAligned(alignFace(f.lm, f.src)));
    $('#es').textContent = `${got.length} / ${total}`; $('#eb').style.width = (got.length / total * 100) + '%';
    if (++k >= n) { k = 0; si++; }
    await sleep(750);
  }
  md.hidden = true; md.innerHTML = ''; S.enrolling = false;
  if (cancelled) { toast('등록을 취소했어요'); return; }
  p.samples.push(...got);
  await savePeople(); toast(`${p.name}님 얼굴 ${got.length}장 등록 완료`);
  renderSettings(); if (!cfg.cameraOn) stopCamera(); else loop();
}

/* ---------- 알림 · 화면 켜 둠 ---------- */
let toastT;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600);
}
let wl = null;
async function keepAwake() { try { if (navigator.wakeLock && document.visibilityState === 'visible') { wl = await navigator.wakeLock.request('screen'); wl.addEventListener('release', () => wl = null); } } catch {} }

/* ---------- 설정 화면 ---------- */
async function sha(s) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('homeclock:' + s)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }
function askPin() {
  return new Promise(res => {
    const md = $('#modal'); md.hidden = false;
    md.innerHTML = `<div class="pin"><div style="font-size:18px">설정 비밀번호</div><input type="password" inputmode="numeric" id="pi" autocomplete="off"><div class="row" style="justify-content:center"><button class="btn" id="pc">취소</button><button class="btn pri" id="po">확인</button></div><div class="sub" id="pe" style="color:#e58a5a;min-height:20px"></div></div>`;
    const inp = $('#pi'); inp.focus();
    const done = v => { md.hidden = true; md.innerHTML = ''; res(v); };
    $('#pc').onclick = () => done(false);
    const go = async () => { if ((await sha(inp.value)) === cfg.pinHash) done(true); else { $('#pe').textContent = '비밀번호가 달라요'; inp.value = ''; } };
    $('#po').onclick = go; inp.onkeydown = e => { if (e.key === 'Enter') go(); };
  });
}
async function openSettings() {
  if (cfg.pinHash && !(await askPin())) return;
  $('#settings').hidden = false; renderSettings(false); evalMode();
  S.liveTimer = setInterval(() => { const l = $('#live'); if (l) l.textContent = liveSummary(); }, 700);
}
function closeSettings() {
  $('#settings').hidden = true; clearInterval(S.liveTimer); evalMode();
  refreshEvents(); loadWeather(); renderView(false); renderWeather();
}
function liveSummary() {
  const bits = [];
  bits.push(`카메라: ${Cam.ok ? '켜짐' : (cfg.cameraOn ? '꺼짐 (' + (Cam.err || '대기') + ')' : '사용 안 함')}`);
  bits.push(`얼굴 검출 모델: ${F.ready ? '준비됨' : '대기'} · 인식 모델: ${O.sess ? '준비됨' : (O.err || '대기')}`);
  bits.push(S.liveText || '—');
  bits.push(`지금 화면: ${(people.find(p => p.id === S.active) || {}).name || '우리 가족(기본)'}`);
  return bits.join('\n');
}
function calChips(selected, attr) {
  if (!S.cals.length) return `<p class="hint">캘린더 목록이 비어 있어요. 위에서 “캘린더 불러오기”를 눌러 주세요.</p>`;
  return `<div class="chips">${S.cals.map(c => `<label class="chip"><input type="checkbox" ${attr} data-cal="${esc(c.id)}" ${selected.includes(c.id) ? 'checked' : ''}><i style="background:${esc(c.color || '#888')}"></i>${esc(c.name)}</label>`).join('')}</div>`;
}
function renderSettings(keep = true) {
  const root = $('#settings'), sc = keep ? root.scrollTop : 0;
  const modelSt = O.sess ? `<span class="status ok">준비됨</span>` : `<span class="status no">${esc(O.err || '파일 필요')}</span>`;
  root.innerHTML = `<div class="sx">
  <div class="top"><div><h1>우리 집 시계 설정</h1><div class="lead">가족 얼굴마다 보여 줄 일정을 고르고, 화면 보호 방식을 정해요.</div></div><button class="btn" data-act="close">닫기</button></div>

  <h2>1 · 구글 캘린더 연결</h2>
  <div class="card">
    <div class="row"><label>연결 주소</label><input type="url" data-cfg="scriptUrl" value="${esc(cfg.scriptUrl)}" placeholder="https://script.google.com/macros/s/…/exec"></div>
    <div class="row"><label>비밀 키</label><input type="password" data-cfg="scriptKey" value="${esc(cfg.scriptKey)}" placeholder="Code.gs에 적은 키"></div>
    <div class="row"><label>일정 범위</label><select data-cfg="days" data-type="num">${[1, 3, 7, 14, 30].map(d => `<option value="${d}" ${cfg.days === d ? 'selected' : ''}>${d}일</option>`).join('')}</select>
      <button class="btn pri" data-act="loadcals">캘린더 불러오기</button></div>
    <p class="hint" id="calmsg">${S.cals.length ? `캘린더 ${S.cals.length}개를 불러왔어요.` : 'Apps Script를 배포한 주소와 키를 넣고 불러오기를 눌러요.'}</p>
  </div>

  <h2>2 · 가족과 일정 선택</h2>
  <div class="card">
    <h3 style="font-family:var(--serif);font-weight:400;font-size:24px">기본 화면 <small style="font-family:var(--sans);font-size:12.5px;color:#8f8670">얼굴이 인식되지 않을 때 · 손님</small></h3>
    ${calChips(cfg.commonCals || [], 'data-common')}
  </div>
  <div class="card">
    ${people.length ? people.map(p => `<div class="person" data-pid="${esc(p.id)}">
      <h3>${esc(p.name)} <small><span class="status ${p.samples.length ? 'ok' : 'no'}">얼굴 ${p.samples.length}장</span></small></h3>
      ${calChips(p.calIds || [], 'data-pcal="' + esc(p.id) + '"')}
      <div class="row"><button class="btn pri" data-act="enroll" data-id="${esc(p.id)}">${p.samples.length ? '얼굴 추가 등록' : '얼굴 등록'}</button>
        <button class="btn" data-act="clearface" data-id="${esc(p.id)}">얼굴 지우기</button>
        <button class="btn" data-act="rename" data-id="${esc(p.id)}">이름 바꾸기</button>
        <button class="btn dng" data-act="delperson" data-id="${esc(p.id)}">삭제</button></div></div>`).join('') : `<p class="hint" style="margin:0">아직 가족이 없어요. 아래에서 추가해 주세요.</p>`}
    <div class="row" style="margin-top:16px"><input type="text" id="newname" placeholder="이름 (예: 엄마, 아빠, 동생)" maxlength="12"><button class="btn pri" data-act="addperson">+ 가족 추가</button></div>
  </div>

  <h2>3 · 얼굴 인식</h2>
  <div class="card">
    <div class="row"><label>카메라 인식</label><label class="chip"><input type="checkbox" data-cfg="cameraOn" data-type="bool" ${cfg.cameraOn ? 'checked' : ''}> 켜기 (전면 카메라로 사람을 알아봐요)</label></div>
    <div class="row"><label>인식 모델</label>${modelSt} <button class="btn" data-act="pickmodel">모델 파일 선택 (glintr100_int8.onnx)</button><input type="file" id="modelfile" accept=".onnx" hidden></div>
    <div class="row"><label>엄격도 (${cfg.thr})</label><input type="range" min="0.25" max="0.6" step="0.01" value="${cfg.thr}" data-cfg="thr" data-type="num"></div>
    <div class="row"><label>구분 여유 (${cfg.margin})</label><input type="range" min="0" max="0.15" step="0.01" value="${cfg.margin}" data-cfg="margin" data-type="num"></div>
    <div class="row"><label>인식 거리 (${Math.round(cfg.minFace * 100)}%)</label><input type="range" min="0.1" max="0.4" step="0.01" value="${cfg.minFace}" data-cfg="minFace" data-type="num"></div>
    <div class="row"><label>자리 비움 (${cfg.lostSec}초)</label><input type="range" min="3" max="30" step="1" value="${cfg.lostSec}" data-cfg="lostSec" data-type="num"></div>
    <div class="live" id="live">${esc(liveSummary())}</div>
    <p class="hint">엄격도를 올리면 오인식이 줄고, 내리면 잘 알아봐요. 가족끼리 닮았으면 “구분 여유”를 올려 보세요. 얼굴 데이터는 이 기기 안에만 저장되고 밖으로 나가지 않아요.</p>
  </div>

  <h2>4 · 날씨 위치</h2>
  <div class="card">
    <div class="row"><label>위치</label><input type="text" data-cfg="locName" value="${esc(cfg.locName)}" placeholder="예: 우리 집"><button class="btn" data-act="geo">현재 위치 사용</button></div>
    <div class="row"><label>위도 / 경도</label><input type="number" step="0.0001" data-cfg="lat" data-type="numnull" value="${cfg.lat ?? ''}" placeholder="37.5665"><input type="number" step="0.0001" data-cfg="lon" data-type="numnull" value="${cfg.lon ?? ''}" placeholder="126.9780"></div>
    <p class="hint">날씨와 미세먼지는 Open-Meteo 자료예요(에어코리아와 값이 조금 다를 수 있어요).</p>
  </div>

  <h2>5 · 화면과 번인 방지</h2>
  <div class="card">
    <div class="row"><label>글자 크기 (${cfg.scale.toFixed(2)})</label><input type="range" min="0.7" max="1.4" step="0.05" value="${cfg.scale}" data-cfg="scale" data-type="num"></div>
    <div class="row"><label>시간 표시</label><select data-cfg="h12" data-type="bool12"><option value="1" ${cfg.h12 ? 'selected' : ''}>오전/오후 12시간</option><option value="0" ${!cfg.h12 ? 'selected' : ''}>24시간</option></select></div>
    <div class="row"><label>조금씩 이동</label><label class="chip"><input type="checkbox" data-cfg="shift" data-type="bool" ${cfg.shift ? 'checked' : ''}> 화면 전체를 천천히 움직여 한 곳이 계속 켜지지 않게 해요</label></div>
    <div class="row"><label>한가할 때 (${cfg.idleMin ? cfg.idleMin + '분' : '사용 안 함'})</label><input type="range" min="0" max="60" step="5" value="${cfg.idleMin}" data-cfg="idleMin" data-type="num"></div>
    <div class="row"><label>야간 절전</label><label class="chip"><input type="checkbox" data-cfg="nightOn" data-type="bool" ${cfg.nightOn ? 'checked' : ''}> 사용</label><input type="time" data-cfg="nightStart" value="${cfg.nightStart}" style="flex:0 1 130px"> ~ <input type="time" data-cfg="nightEnd" value="${cfg.nightEnd}" style="flex:0 1 130px"></div>
    <p class="hint">한가할 때는 카메라로 사람이 없는 걸 확인한 뒤, 야간에는 시간이 되면 시계만 작고 어둡게 떠서 천천히 돌아다녀요. 사람이 다가오거나 화면을 누르면 바로 켜져요. 밝기 자체는 태블릿의 “적응형 밝기”가 맡아요. 순백색·테두리·고정 선은 쓰지 않았어요.</p>
  </div>

  <h2>6 · 보안과 백업</h2>
  <div class="card">
    <div class="row"><label>설정 비밀번호</label><input type="password" inputmode="numeric" id="newpin" placeholder="${cfg.pinHash ? '새 비밀번호로 바꾸기' : '숫자 4자리 이상 (선택)'}" style="flex:1 1 180px"><button class="btn" data-act="setpin">저장</button>${cfg.pinHash ? '<button class="btn dng" data-act="clearpin">해제</button>' : ''}</div>
    <div class="row"><button class="btn" data-act="export">설정·얼굴 내보내기</button><button class="btn" data-act="import">가져오기</button><input type="file" id="impfile" accept=".json" hidden></div>
    <p class="hint">다른 기기(갤럭시 탭 ↔ 노트9 등)로 옮길 때 쓰세요. 내보낸 파일에는 얼굴 특징값이 들어 있으니 안전하게 보관해 주세요. 인식 모델(onnx)은 파일이 크므로 기기마다 한 번씩 선택해 주세요.</p>
  </div>
  </div>`;
  root.scrollTop = sc;
}

document.addEventListener('click', async e => {
  const act = e.target.closest('[data-act]');
  if (!act) return;
  const a = act.dataset.act, id = act.dataset.id;
  try {
    if (a === 'close') closeSettings();
    else if (a === 'loadcals') { act.disabled = true; $('#calmsg').textContent = '불러오는 중…'; try { await fetchCalendars(); renderSettings(); } catch (er) { $('#calmsg').textContent = '실패: ' + er.message; act.disabled = false; } }
    else if (a === 'addperson') { const n = $('#newname').value.trim(); if (!n) return toast('이름을 입력해 주세요'); people.push({ id: 'p' + Date.now().toString(36), name: n, calIds: [], samples: [] }); await savePeople(); renderSettings(); }
    else if (a === 'rename') { const p = people.find(x => x.id === id); const n = prompt('새 이름', p.name); if (n && n.trim()) { p.name = n.trim().slice(0, 12); await savePeople(); renderSettings(); } }
    else if (a === 'delperson') { const p = people.find(x => x.id === id); if (confirm(`${p.name}님과 얼굴 데이터를 삭제할까요?`)) { people = people.filter(x => x.id !== id); if (S.active === id) S.active = null; await savePeople(); renderSettings(); } }
    else if (a === 'clearface') { const p = people.find(x => x.id === id); if (confirm(`${p.name}님의 등록된 얼굴을 모두 지울까요?`)) { p.samples = []; await savePeople(); renderSettings(); } }
    else if (a === 'enroll') await enroll(id);
    else if (a === 'pickmodel') $('#modelfile').click();
    else if (a === 'geo') navigator.geolocation.getCurrentPosition(p => { cfg.lat = +p.coords.latitude.toFixed(4); cfg.lon = +p.coords.longitude.toFixed(4); if (!cfg.locName) cfg.locName = '현재 위치'; saveCfg(); renderSettings(); toast('위치를 저장했어요'); }, () => toast('위치를 가져오지 못했어요'), { timeout: 10000 });
    else if (a === 'setpin') { const v = $('#newpin').value.trim(); if (!/^\d{4,12}$/.test(v)) return toast('숫자 4자리 이상으로 해 주세요'); cfg.pinHash = await sha(v); await saveCfg(); renderSettings(); toast('비밀번호를 저장했어요'); }
    else if (a === 'clearpin') { cfg.pinHash = ''; await saveCfg(); renderSettings(); }
    else if (a === 'export') exportAll();
    else if (a === 'import') $('#impfile').click();
  } catch (er) { toast(er.message || String(er)); }
});
document.addEventListener('change', async e => {
  const t = e.target;
  if (t.id === 'modelfile') { try { toast('모델을 읽는 중…'); await importModel(t.files[0]); toast('인식 모델을 준비했어요'); renderSettings(); if (cfg.cameraOn) loop(); } catch (er) { toast(er.message); } return; }
  if (t.id === 'impfile') { try { await importAll(t.files[0]); } catch (er) { toast('가져오기 실패: ' + er.message); } return; }
  if (t.dataset.common !== undefined) { toggle(cfg.commonCals, t.dataset.cal, t.checked); await saveCfg(); refreshEvents(); return; }
  if (t.dataset.pcal) { const p = people.find(x => x.id === t.dataset.pcal); p.calIds = p.calIds || []; toggle(p.calIds, t.dataset.cal, t.checked); await savePeople(); refreshEvents(); return; }
  if (t.dataset.cfg) {
    const k = t.dataset.cfg, ty = t.dataset.type;
    let v = t.value;
    if (ty === 'num') v = parseFloat(v); else if (ty === 'numnull') v = v === '' ? null : parseFloat(v);
    else if (ty === 'bool') v = t.checked; else if (ty === 'bool12') v = v === '1';
    cfg[k] = v; await saveCfg(); applyCfg(k);
    if (['thr', 'margin', 'minFace', 'lostSec', 'scale', 'idleMin'].includes(k) || ty === 'bool12') renderSettings();
  }
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.type === 'range' && t.dataset.cfg) { cfg[t.dataset.cfg] = parseFloat(t.value); if (t.dataset.cfg === 'scale') applyCfg('scale'); }
});
function toggle(arr, v, on) { const i = arr.indexOf(v); if (on && i < 0) arr.push(v); if (!on && i >= 0) arr.splice(i, 1); }

function exportAll() {
  const data = { v: 1, cfg: { ...cfg, pinHash: '' }, people: people.map(p => ({ ...p, samples: p.samples.map(s => Array.from(s)) })) };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  a.download = 'homeclock-backup.json'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
async function importAll(file) {
  const j = JSON.parse(await file.text());
  if (!j || j.v !== 1) throw new Error('백업 파일이 아니에요');
  if (!confirm('지금 설정과 얼굴 데이터를 이 파일 내용으로 바꿀까요?')) return;
  const keepPin = cfg.pinHash;
  cfg = { ...DEF, ...j.cfg, pinHash: keepPin };
  people = (j.people || []).map(p => ({ ...p, samples: (p.samples || []).map(s => Float32Array.from(s)) }));
  await saveCfg(); await savePeople(); applyCfg(); renderSettings(); toast('가져왔어요');
}

/* ---------- 설정 반영 ---------- */
function applyCfg(k) {
  document.documentElement.style.setProperty('--ui', cfg.scale);
  if (!k || k === 'h12') { lastMinuteKey = ''; tickClock(); }
  if (!k || k === 'shift') drift();
  if (k === 'cameraOn') applyCamera();
  if (k === 'lat' || k === 'lon') loadWeather();
  if (k === 'days') refreshEvents();
}

/* ---------- 화면 누르면 설정 버튼 잠깐 표시 ---------- */
let gearT, pressT;
function showGear() { const g = $('#gear'); g.classList.add('show'); clearTimeout(gearT); gearT = setTimeout(() => g.classList.remove('show'), 5000); }
document.addEventListener('pointerdown', e => {
  if (!$('#settings').hidden || !$('#modal').hidden) return;
  wake(45);
  if (e.target.closest('#gear')) return;
  showGear();
  if (e.target.closest('#clock,#calm')) { clearTimeout(pressT); pressT = setTimeout(openSettings, 1500); }
});
['pointerup', 'pointercancel', 'pointermove'].forEach(ev => document.addEventListener(ev, e => { if (ev !== 'pointermove' || Math.abs(e.movementX) + Math.abs(e.movementY) > 6) clearTimeout(pressT); }));
$('#gear').addEventListener('click', openSettings);

/* ---------- 시작 ---------- */
async function boot() {
  try { cfg = { ...DEF, ...((await DB.get('cfg')) || {}) }; people = (await DB.get('people')) || []; S.cals = (await DB.get('cals')) || []; S.events = (await DB.get('events')) || []; } catch (e) { console.warn(e); }
  try { const w = JSON.parse(localStorage.getItem('wx') || 'null'); if (w) { S.wx = w; renderWeather(); } } catch {}
  applyCfg(); renderView(false); tickClock();
  setInterval(tickClock, 1000);
  setInterval(drift, 40000);
  setInterval(() => { if (document.body.classList.contains('calm')) roamCalm(); }, 70000);
  setInterval(loadWeather, 20 * 60000);
  setInterval(refreshEvents, 10 * 60000);
  loadWeather(); refreshEvents();
  keepAwake(); document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { keepAwake(); renderView(false); loadWeather(); refreshEvents(); if (cfg.cameraOn) applyCamera(); } });
  if (cfg.cameraOn) applyCamera();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
boot();
