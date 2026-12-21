'use strict';
/* 우리 집 시계 — 사람이 오면 정보(날씨·미세먼지)를 크게, 없으면 시계를 크게 보여 주는 설치형 웹(PWA)
 * 카메라는 "사람이 있는지"만 봅니다. 얼굴을 알아보거나 저장하지 않고, 영상은 기기 밖으로 나가지 않아요. */

const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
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
  return { get: k => tx('readonly', s => s.get(k)), set: (k, v) => tx('readwrite', s => s.put(v, k)) };
})();

/* ---------- 상태 ---------- */
const DEF = {
  lat: null, lon: null, locName: '',
  cameraOn: true, dist: 0.18, nearHold: 20,          // dist: 사람으로 칠 얼굴 크기(화면 높이 대비). 작을수록 멀리서도 감지
  shift: true, idleMin: 15, idleAct: 'dim',
  nightOn: true, nightStart: '23:00', nightEnd: '06:00', nightAct: 'dim',   // dim: 시계만 작고 어둡게 / sleep: 화면 끄기
  scale: 1, weight: 500, h12: true, pinHash: '',
};
let cfg = { ...DEF };
const S = { wx: null, lastActivity: Date.now(), wakeUntil: 0, nearUntil: 0, hb: 0, faceH: 0, live: '' };
const saveCfg = () => DB.set('cfg', cfg);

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
let lastKey = '';
function tickClock() {
  const d = new Date();
  const key = `${d.getFullYear()}${d.getMonth()}${d.getDate()}${d.getHours()}${d.getMinutes()}${cfg.h12}`;
  if (key !== lastKey) {
    lastKey = key;
    const t = timeParts(d), dl = d.toLocaleDateString('ko-KR', { month: 'long', day: 'numeric', weekday: 'long' });
    $('#hm').textContent = t.hm; $('#ampm').textContent = t.ap;
    $('#dateLine').textContent = dl; $('#lunar').textContent = lunarStr(d);
    $('#calmTime').textContent = `${t.ap ? t.ap + ' ' : ''}${t.hm}`; $('#calmDate').textContent = dl;
  }
  evalMode();
}

/* ---------- 번인 방지: 이동 · 절전 화면 · 사람 유무에 따른 크기 ---------- */
let dx = 0, dy = 0;
function drift() {
  const st = $('#stage');
  if (!cfg.shift) { st.style.transform = ''; return; }
  const m = Math.min(innerWidth, innerHeight) * 0.022;
  dx = clamp(dx + rnd(-1, 1) * m * 0.7, -m, m); dy = clamp(dy + rnd(-1, 1) * m * 0.7, -m, m);
  st.style.transform = `translate(${dx.toFixed(1)}px,${dy.toFixed(1)}px)`;
}
function roamCalm() {
  const b = $('#calmBox'); b.classList.add('hide');
  setTimeout(() => { b.style.left = rnd(6, 52) + '%'; b.style.top = rnd(10, 68) + '%'; b.classList.remove('hide'); }, 1700);
}
function inNight(d) {
  const [a1, a2] = cfg.nightStart.split(':').map(Number), [b1, b2] = cfg.nightEnd.split(':').map(Number);
  const m = d.getHours() * 60 + d.getMinutes(), s = a1 * 60 + a2, e = b1 * 60 + b2;
  return s <= e ? (m >= s && m < e) : (m >= s || m < e);
}
const cameraWorks = () => Cam.ok && F.ready && Date.now() - S.hb < 10000;
let wl = null, sleeping = false;
async function keepAwake() { try { if (navigator.wakeLock && document.visibilityState === 'visible' && !wl) { wl = await navigator.wakeLock.request('screen'); wl.addEventListener('release', () => wl = null); } } catch {} }
function letSleep() { try { if (wl) wl.release(); } catch {} wl = null; }
function evalMode() {
  const now = Date.now();
  const night = cfg.nightOn && inNight(new Date());
  const idle = cameraWorks() && cfg.idleMin > 0 && now - S.lastActivity > cfg.idleMin * 60000;
  const calm = !(now < S.wakeUntil) && (night || idle) && $('#settings').hidden;
  document.body.classList.toggle('calm', calm);
  document.body.classList.toggle('near', now < S.nearUntil);
  // 화면 끄기 방식이면 화면 켜 둠을 풀어서 태블릿의 화면 꺼짐 시간이 동작하게 합니다(분할 화면의 다른 앱 번인까지 막음)
  const wantSleep = calm && ((night && cfg.nightAct === 'sleep') || (!night && idle && cfg.idleAct === 'sleep'));
  if (wantSleep !== sleeping) { sleeping = wantSleep; sleeping ? letSleep() : keepAwake(); }
}
function wake(sec) {
  S.lastActivity = Date.now(); S.wakeUntil = Math.max(S.wakeUntil, Date.now() + sec * 1000); evalMode();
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
      fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,weather_code,relative_humidity_2m,wind_speed_10m,wind_gusts_10m,is_day&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,uv_index_max,sunrise,sunset&wind_speed_unit=ms&timezone=auto&past_days=1&forecast_days=1`).then(r => r.json()),
      fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=pm10,pm2_5&timezone=auto`).then(r => r.json()),
    ]);
    if (a.status !== 'fulfilled' || !a.value.current) throw new Error('weather');
    const w = a.value, air = b.status === 'fulfilled' ? b.value.current : null, d = w.daily, i = d.temperature_2m_max.length - 1;   // 마지막이 오늘, 그 앞이 어제
    S.wx = { at: Date.now(), t: w.current.temperature_2m, feel: w.current.apparent_temperature, code: w.current.weather_code,
      hum: w.current.relative_humidity_2m, wind: w.current.wind_speed_10m, gust: w.current.wind_gusts_10m, day: w.current.is_day,
      hi: d.temperature_2m_max[i], lo: d.temperature_2m_min[i], pop: d.precipitation_probability_max[i], rain: d.precipitation_sum?.[i], uv: d.uv_index_max?.[i],
      yhi: i > 0 ? d.temperature_2m_max[i - 1] : null, ylo: i > 0 ? d.temperature_2m_min[i - 1] : null,
      rise: d.sunrise?.[i] || '', set: d.sunset?.[i] || '',
      pm10: air?.pm10 ?? null, pm25: air?.pm2_5 ?? null };
    try { localStorage.setItem('wx', JSON.stringify(S.wx)); } catch {}
    renderWeather();
  } catch { renderWeather(); }
}

/* ---------- 날씨 멘트: 조건마다 문구 여러 개 → 시간에 따라 돌아가며 보여 줌. p가 작을수록 중요 ---------- */
const RAIN = [61, 63, 65, 66, 67, 80, 81, 82], SNOW = [71, 73, 75, 77, 85, 86];
function tipsFor(w, now = new Date()) {
  const L = [];                                        // {p, t:[문구들]}
  const add = (p, ...t) => L.push({ p, t });
  const h = now.getHours(), mins = h * 60 + now.getMinutes();
  const g25 = dustGrade(w.pm25, [15, 35, 75]), g10 = dustGrade(w.pm10, [30, 80, 150]), gd = Math.max(g25, g10);
  const feel = w.feel, snow = SNOW.includes(w.code), thunder = [95, 96, 99].includes(w.code);
  const wet = !snow && (RAIN.includes(w.code) || w.pop >= 60 || [51, 53, 55, 56, 57].includes(w.code));
  const range = w.hi - w.lo;
  const hm = s => { const m = /T(\d\d):(\d\d)/.exec(s || ''); return m ? +m[1] * 60 + +m[2] : null; };
  const rise = hm(w.rise), set = hm(w.set);

  // 1. 위험·특보급
  if (thunder) add(1, '천둥번개가 쳐요 · 밖은 조심하세요', '번개가 쳐요 · 가능하면 실내에 계세요', '뇌우가 와요 · 전자기기 코드를 뽑아 두면 안전해요');
  if (w.gust >= 20) add(1, '바람이 아주 세요 · 간판·화분 조심하세요', '강풍이 불어요 · 밖에 둔 물건이 날아갈 수 있어요');
  if (feel <= -12) add(1, '한파예요 · 외출은 꼭 필요할 때만', '매서운 추위예요 · 수도 동파 조심하세요', '아주 위험한 추위예요 · 노출 부위를 가려 주세요');
  if (feel >= 35) add(1, '폭염이에요 · 한낮 외출은 피하세요', '너무 더워요 · 물을 자주 드세요', '열대야·폭염 주의 · 에어컨과 선풍기를 같이 쓰세요');
  if (gd >= 4) add(1, '미세먼지가 매우 나빠요 · 외출을 줄이고 마스크를 쓰세요', '공기가 아주 탁해요 · 창문을 닫아 두세요', '미세먼지 매우 나쁨 · 공기청정기를 켜 주세요');
  if (snow && [75, 86].includes(w.code)) add(1, '눈이 많이 와요 · 이동 시간을 넉넉히 잡으세요', '폭설이에요 · 길이 많이 미끄러워요');

  // 2. 강수
  if (snow) add(2, '눈이 와요 · 길이 미끄러워요', '눈이 내려요 · 장갑과 따뜻한 신발을 챙기세요', '함박눈이 올지도 몰라요 · 창밖을 보세요', '눈이 와요 · 운전은 천천히');
  if ([65, 82].includes(w.code)) add(2, '비가 세게 와요 · 우산이 있어도 젖을 수 있어요', '폭우예요 · 물 고인 곳은 피하세요', '세찬 비가 와요 · 외출은 조심하세요');
  if ([66, 67, 56, 57].includes(w.code)) add(2, '얼어붙는 비가 와요 · 길이 매우 미끄러워요', '빙판이 생길 수 있어요 · 걸을 땐 천천히');
  if ([61, 63, 80, 81].includes(w.code)) add(2, '우산을 챙기세요', '비가 와요 · 우산 꼭 챙기세요', '비가 오네요 · 신발이 젖지 않게 조심하세요', '빗길 조심하세요 · 서두르지 마세요', '우산 챙기셨나요? 비가 와요');
  if ([51, 53, 55].includes(w.code)) add(2, '이슬비가 와요 · 가벼운 우산이면 충분해요', '보슬비가 내려요 · 모자나 우산을 챙기세요');
  if (!wet && !snow && w.pop >= 40) add(3, `비 올 확률 ${w.pop}% · 접이식 우산을 챙기세요`, `오늘 비 소식이 있어요 (${w.pop}%) · 우산을 가방에 넣어 두세요`, '구름이 많고 비가 올 수도 있어요');
  if (!wet && !snow && w.pop >= 30 && w.pop < 40) add(5, `비 올 확률 ${w.pop}% · 혹시 모르니 우산을 챙겨도 좋아요`);
  if (w.rain >= 20 && wet) add(3, `오늘 비가 ${Math.round(w.rain)}mm 정도 와요 · 꽤 많아요`);
  if (w.code === 45 || w.code === 48) add(2, '안개가 꼈어요 · 운전은 천천히', '안개가 짙어요 · 밝은 옷을 입으면 눈에 잘 띄어요', '시야가 좋지 않아요 · 길 조심하세요');

  // 3. 미세먼지
  if (gd === 3) add(3, '미세먼지가 나빠요 · 마스크를 쓰세요', '공기가 탁해요 · 환기는 짧게 하세요', '미세먼지 나쁨 · 외출 후엔 손과 얼굴을 씻어요', '미세먼지가 나빠요 · 공기청정기를 켜 두세요', '오늘은 실내 운동이 좋아요 · 미세먼지가 나빠요');
  if (gd === 2 && (g25 === 2 || g10 === 2)) add(7, '미세먼지 보통 · 예민하다면 마스크를 챙기세요', '공기는 그럭저럭이에요 · 오래 야외에 있진 마세요');
  if (gd === 1 && !wet && !snow) add(6, '공기가 맑아요 · 환기하기 좋아요', '미세먼지가 없어요 · 창문을 활짝 열어 보세요', '하늘이 깨끗해요 · 산책하기 좋아요', '숨 쉬기 좋은 날이에요');

  // 4. 기온(체감)
  const cold = feel <= 8;
  if (feel <= -5 && feel > -12) add(4, '아주 추워요 · 따뜻하게 입으세요', '영하의 추위예요 · 목도리와 장갑을 챙기세요', '손발이 시려워요 · 두꺼운 양말을 신으세요', '패딩이 필요한 날이에요', '귀와 목을 꼭 감싸세요');
  if (feel <= 0 && feel > -5) add(4, '영하예요 · 두꺼운 외투를 입으세요', '꽁꽁 얼어요 · 장갑을 챙기세요', '찬바람이 매워요 · 목도리 필수예요', '몸을 따뜻하게 하세요 · 따뜻한 차 한 잔 어때요');
  if (feel > 0 && feel <= 5) add(4, '쌀쌀해요 · 겉옷을 챙기세요', '추워요 · 도톰한 외투를 입으세요', '찬 기운이 돌아요 · 목을 따뜻하게 하세요', '코트나 패딩이 좋아요');
  if (feel > 5 && feel <= 10) add(5, '조금 쌀쌀해요 · 가벼운 코트나 두꺼운 가디건을 입으세요', '아침저녁으로 서늘해요 · 겉옷을 챙기세요', '니트와 재킷이 어울리는 날씨예요');
  if (feel > 10 && feel <= 16) add(6, '선선해요 · 가벼운 겉옷이면 좋아요', '바람막이나 가디건이 딱 좋아요', '산뜻한 날씨예요 · 얇은 겉옷을 챙기세요');
  if (feel > 16 && feel <= 22) add(7, '날씨가 포근해요 · 지내기 좋아요', '활동하기 딱 좋은 날씨예요', '얇은 긴팔이면 충분해요', '기분 좋은 기온이에요');
  if (feel > 22 && feel <= 27) add(7, '조금 따뜻해요 · 반팔도 괜찮아요', '가볍게 입고 나가도 좋아요', '살짝 더워요 · 얇은 옷이 편해요');
  if (feel > 27 && feel < 31) add(4, '더워요 · 시원한 옷을 입으세요', '더운 날이에요 · 물을 자주 드세요', '햇볕을 피해 그늘로 다니세요', '시원한 음료 한 잔 생각나는 날씨예요');
  if (feel >= 31 && feel < 35) add(3, '무더워요 · 물을 자주 드세요', '푹푹 쪄요 · 한낮 야외 활동은 줄이세요', '더위 조심하세요 · 모자와 물을 챙기세요', '에어컨을 적당히 켜 두세요');

  // 5. 일교차·어제 대비
  if (range >= 12) add(3, `일교차가 ${Math.round(range)}°나 돼요 · 겉옷을 꼭 챙기세요`, `낮과 밤 기온 차가 커요 (${Math.round(range)}°) · 벗고 입기 쉬운 옷이 좋아요`, '아침엔 춥고 낮엔 따뜻해요 · 겹쳐 입으세요');
  else if (range >= 9) add(5, `일교차가 ${Math.round(range)}° 정도예요 · 얇은 겉옷이 있으면 좋아요`);
  if (w.yhi != null) {
    const dd = w.hi - w.yhi;
    if (dd >= 5) add(4, `어제보다 ${Math.round(dd)}° 높아요 · 한결 따뜻해요`, `어제보다 많이 따뜻해요 (+${Math.round(dd)}°)`);
    if (dd <= -5) add(4, `어제보다 ${Math.round(-dd)}° 낮아요 · 어제보다 춥게 입으세요`, `어제보다 기온이 뚝 떨어졌어요 (${Math.round(dd)}°)`);
  }
  if (w.lo <= 0 && h < 10) add(3, '길이 얼었을 수 있어요 · 미끄럼 조심하세요', '아침 빙판길 조심하세요', '차 유리에 서리가 꼈을 수 있어요');
  if (w.lo <= -8) add(3, '수도관이 얼 수 있어요 · 물을 조금씩 틀어 두세요', '동파 조심하세요 · 보일러 외출 모드는 끄지 마세요');

  // 6. 바람·습도·자외선
  if (w.wind >= 10 && w.gust < 20) add(3, '바람이 세게 불어요 · 우산이 뒤집힐 수 있어요', '강한 바람이 불어요 · 모자는 꼭 눌러 쓰세요');
  else if (w.wind >= 6) add(5, '바람이 센 편이에요 · 체감이 더 낮아요', '바람이 불어요 · 옷깃을 여미세요');
  if (cold && w.wind >= 5) add(4, '바람 때문에 더 추워요 · 목도리를 하세요', '찬바람이 불어요 · 체감온도가 훨씬 낮아요');
  if (w.hum <= 30 && !wet && !snow) add(5, '공기가 건조해요 · 물을 자주 마시세요', '많이 건조해요 · 가습기를 켜 보세요', '건조해요 · 입술과 손에 보습제를 바르세요', '건조한 날이에요 · 불씨 조심하세요');
  if (w.hum <= 22) add(3, '아주 건조해요 · 화재 조심하세요', '불씨 하나도 위험해요 · 가습기를 켜 두세요');
  if (w.hum >= 85 && !wet) add(5, '습해요 · 제습기나 환기가 필요해요', '눅눅한 날이에요 · 빨래는 실내에서 제습과 함께');
  if (w.hum >= 75 && feel >= 26) add(4, '후텁지근해요 · 불쾌지수가 높아요', '습하고 더워요 · 시원한 곳에서 쉬세요');
  if (w.uv >= 8 && h >= 8 && h <= 17) add(3, '자외선이 아주 강해요 · 선크림과 모자를 챙기세요', '햇볕이 따가워요 · 한낮 야외는 피하세요');
  else if (w.uv >= 6 && h >= 8 && h <= 17) add(4, '자외선이 강해요 · 선크림을 바르세요', '햇살이 강해요 · 선글라스를 챙기세요');
  else if (w.uv >= 3 && h >= 9 && h <= 16 && !wet && !snow) add(7, '자외선이 보통이에요 · 오래 밖에 있으면 선크림을 바르세요');

  // 7. 생활 팁(날씨 좋은 날)
  const nice = !wet && !snow && !thunder && w.pop < 30;
  if (nice && gd <= 2 && feel >= 14 && feel <= 26 && h >= 8 && h < 18) add(6, '나들이하기 좋은 날이에요', '산책하기 딱 좋은 날씨예요', '오늘은 밖에서 시간을 보내 보세요', '소풍 가기 좋은 날씨예요', '운동하기 좋은 날이에요');
  if (nice && w.hum <= 55 && feel >= 8 && h >= 7 && h < 15) add(7, '빨래가 잘 마르는 날이에요', '이불을 널어 말리기 좋은 날이에요', '세차하기 좋은 날씨예요');
  if (wet && h >= 6 && h < 20) add(6, '비 오는 날엔 따뜻한 국물이 생각나요', '빗소리 들으며 차 한 잔 어때요', '빨래는 실내에 널어 주세요', '우산은 현관 앞에 두세요');
  if (snow) add(6, '눈 오는 날엔 따뜻한 코코아 한 잔', '눈사람을 만들 수 있을지도 몰라요');
  if (!wet && !snow && w.code <= 1 && w.day === 1 && h >= 9 && h < 16) add(6, '하늘이 맑아요', '햇살이 좋아요 · 환기하기 좋아요', '맑은 하루예요');
  if (!wet && !snow && w.code === 3) add(8, '구름이 많아요 · 하늘이 흐려요', '흐린 하루예요 · 기분 좋은 일 생기길 바라요');
  if (w.code === 2) add(8, '구름이 조금 있어요 · 대체로 괜찮은 날씨예요');

  // 8. 해 뜨고 지는 시간
  if (set != null && mins >= set - 60 && mins < set) add(6, `해가 곧 져요 (${w.set.slice(11, 16)}) · 어두워지기 전에 들어오세요`, `일몰이 가까워요 · ${w.set.slice(11, 16)}에 해가 져요`);
  if (rise != null && mins >= rise - 30 && mins < rise + 30) add(6, `해가 떠요 (${w.rise.slice(11, 16)})`, '일출 시간이에요 · 창밖을 보세요');
  if (set != null && mins >= set && mins < set + 90 && cold) add(6, '해가 졌어요 · 밤에는 더 추워요 · 따뜻하게 입으세요');

  // 9. 시간대 인사
  if (h >= 5 && h < 9) add(9, '좋은 아침이에요', '일어났어요? 오늘도 힘내요', '상쾌한 아침이에요 · 아침 먹고 가요');
  else if (h >= 11 && h < 13) add(9, '점심 먹을 시간이에요', '맛있는 점심 드세요');
  else if (h >= 17 && h < 20) add(9, '오늘 하루도 수고했어요', '저녁 맛있게 드세요', '집에 오신 걸 환영해요');
  else if (h >= 21 && h < 24) add(9, '하루 마무리 잘 하세요', '늦어지기 전에 쉬어요', '오늘도 고생했어요 · 푹 쉬세요');
  else if (h >= 0 && h < 5) add(9, '늦은 시간이에요 · 푹 주무세요', '밤이 깊었어요 · 이제 자야 해요');

  L.sort((x, y) => x.p - y.p);
  const seed = Math.floor(now / 3600e3);               // 한 시간마다 문구가 돌아가며 바뀜
  return L.map((c, i) => c.t[(seed + i) % c.t.length]);
}
const tipFor = w => tipsFor(w)[0] || '';
function renderWeather() {
  const box = $('#wx'), w = S.wx;
  if (!w) { box.classList.add('off'); return; }
  box.classList.remove('off');
  box.classList.toggle('stale', Date.now() - w.at > 3 * 3600e3);
  $('#wxMain').innerHTML = `${Math.round(w.t)}°<small>${esc(WMO[w.code] || '')}</small>`;
  const g25 = dustGrade(w.pm25, [15, 35, 75]), g10 = dustGrade(w.pm10, [30, 80, 150]);
  let sub = `<span>체감 ${Math.round(w.feel)}°</span><span>최고 ${Math.round(w.hi)}° · 최저 ${Math.round(w.lo)}°</span>`;
  if (w.pop != null && w.pop >= 30) sub += `<span>강수 ${w.pop}%</span>`;
  if (g10) sub += `<b class="g${g10}">미세 ${GL[g10]}</b>`;
  if (g25) sub += `<b class="g${g25}">초미세 ${GL[g25]}</b>`;
  $('#wxSub').innerHTML = sub;
  const tips = tipsFor(w);
  $('#wxTip').textContent = tips[0] || '';
  $('#wxMore').innerHTML = tips.slice(1, 4).map(t => `<div>${esc(t)}</div>`).join('');
}

/* ---------- 카메라 · 사람 감지 (얼굴 위치만 확인, 인식·저장 없음) ---------- */
const Cam = { stream: null, ok: false, video: $('#cam'), err: '' };
const F = { ready: false, loading: null };
async function startCamera() {
  if (Cam.stream) return true;
  try {
    Cam.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
    Cam.video.srcObject = Cam.stream; await Cam.video.play();
    Cam.ok = true; Cam.err = '';
    Cam.stream.getVideoTracks()[0].addEventListener('ended', () => { Cam.ok = false; Cam.stream = null; });
    return true;
  } catch (e) { Cam.ok = false; Cam.stream = null; Cam.err = e.name; return false; }
}
function stopCamera() {
  clearTimeout(S.loopT);
  if (Cam.stream) Cam.stream.getTracks().forEach(t => t.stop());
  Cam.stream = null; Cam.ok = false; Cam.video.srcObject = null; S.faceH = 0; S.live = '';
}
async function initFace() {
  if (F.ready) return;
  if (!F.loading) F.loading = faceapi.nets.tinyFaceDetector.loadFromUri('models').then(() => { F.ready = true; }).catch(e => { F.loading = null; throw e; });
  await F.loading;
}
async function loop() {
  clearTimeout(S.loopT);
  if (!cfg.cameraOn || !Cam.ok || document.visibilityState !== 'visible') return;
  try {
    await initFace();
    const v = Cam.video;
    if (v.videoWidth) {
      const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
      const size = cfg.dist < 0.1 ? 416 : 320;
      const r = await faceapi.detectAllFaces(c, new faceapi.TinyFaceDetectorOptions({ inputSize: size, scoreThreshold: 0.4 }));
      S.hb = Date.now();
      S.faceH = r.length ? Math.max(...r.map(d => d.box.height)) / c.height : 0;
      const now = Date.now();
      if (S.faceH >= cfg.dist) {
        S.nearUntil = now + cfg.nearHold * 1000;
        if (document.body.classList.contains('calm')) wake(60); else S.lastActivity = now;
      }
      S.live = r.length ? `얼굴 ${r.length}개 · 가장 큰 얼굴 ${Math.round(S.faceH * 100)}% (기준 ${Math.round(cfg.dist * 100)}%) → ${S.faceH >= cfg.dist ? '사람 있음' : '너무 작아서 무시'}` : '사람이 보이지 않아요';
      evalMode();
    }
  } catch (e) { S.live = '감지 오류: ' + (e.message || e); }
  S.loopT = setTimeout(loop, document.body.classList.contains('calm') ? 2500 : 1200);
}
async function applyCamera() {
  if (!cfg.cameraOn) { stopCamera(); evalMode(); return; }
  if (await startCamera()) loop();
}

/* ---------- 알림 ---------- */
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600); }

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
function closeSettings() { $('#settings').hidden = true; clearInterval(S.liveTimer); evalMode(); loadWeather(); renderWeather(); }
function liveSummary() {
  const cam = Cam.ok ? '켜짐' : (cfg.cameraOn ? `꺼짐 (${Cam.err || '대기'})` : '사용 안 함');
  return `카메라: ${cam} · 감지 모델: ${F.ready ? '준비됨' : '대기'}\n${S.live || '—'}\n지금 화면: ${document.body.classList.contains('near') ? '사람 있음 (정보 크게)' : '사람 없음 (시계 크게)'}`;
}
const DISTS = [[0.35, '아주 가까이 (약 50cm)'], [0.22, '가까이 (약 1m)'], [0.14, '보통 (약 2m)'], [0.09, '멀리 (약 3m)'], [0.06, '아주 멀리 (약 4m 이상)']];
function renderSettings(keep = true) {
  const root = $('#settings'), sc = keep ? root.scrollTop : 0;
  const nearest = DISTS.reduce((a, b) => Math.abs(b[0] - cfg.dist) < Math.abs(a[0] - cfg.dist) ? b : a);
  root.innerHTML = `<div class="sx">
  <div class="top"><div><h1>우리 집 시계 설정</h1><div class="lead">사람이 오면 정보를 크게, 없으면 시계를 크게 보여 줘요.</div></div><button class="btn" data-act="close">닫기</button></div>

  <h2>1 · 사람 감지 (카메라)</h2>
  <div class="card">
    <div class="row"><label>카메라</label><label class="chip"><input type="checkbox" data-cfg="cameraOn" data-type="bool" ${cfg.cameraOn ? 'checked' : ''}> 사용 (전면 카메라로 사람이 있는지만 봐요)</label></div>
    <div class="row"><label>감지 거리</label><select data-cfg="dist" data-type="num">${DISTS.map(d => `<option value="${d[0]}" ${d === nearest ? 'selected' : ''}>${d[1]}</option>`).join('')}</select></div>
    <div class="row"><label>세밀 조절 (${Math.round(cfg.dist * 100)}%)</label><input type="range" min="0.05" max="0.4" step="0.01" value="${cfg.dist}" data-cfg="dist" data-type="num"></div>
    <div class="row"><label>떠난 뒤 유지 (${cfg.nearHold}초)</label><input type="range" min="5" max="120" step="5" value="${cfg.nearHold}" data-cfg="nearHold" data-type="num"></div>
    <div class="live" id="live">${esc(liveSummary())}</div>
    <p class="hint">이 거리 안에서 얼굴이 보이면 “사람 있음”이에요. 위 상태 줄에서 내가 서 있는 자리의 얼굴 크기(%)를 보고 맞추세요. 멀리서 감지하게 할수록 지나가는 사람이나 사진에도 반응할 수 있어요. 얼굴은 누구인지 알아보지 않고, 영상은 저장되거나 밖으로 나가지 않아요.</p>
  </div>

  <h2>2 · 날씨 위치</h2>
  <div class="card">
    <div class="row"><label>위치</label><input type="text" data-cfg="locName" value="${esc(cfg.locName)}" placeholder="예: 우리 집"><button class="btn" data-act="geo">현재 위치 사용</button></div>
    <div class="row"><label>위도 / 경도</label><input type="number" step="0.0001" data-cfg="lat" data-type="numnull" value="${cfg.lat ?? ''}" placeholder="37.5665"><input type="number" step="0.0001" data-cfg="lon" data-type="numnull" value="${cfg.lon ?? ''}" placeholder="126.9780"></div>
    <p class="hint">날씨와 미세먼지는 Open-Meteo 자료예요(에어코리아와 값이 조금 다를 수 있어요).</p>
  </div>

  <h2>3 · 화면과 번인 방지</h2>
  <div class="card">
    <div class="row"><label>글자 크기 (${cfg.scale.toFixed(2)})</label><input type="range" min="0.7" max="1.4" step="0.05" value="${cfg.scale}" data-cfg="scale" data-type="num"></div>
    <div class="row"><label>글씨 굵기</label><select data-cfg="weight" data-type="num">${[[400, '보통'], [500, '약간 굵게 (기본)'], [600, '굵게'], [700, '아주 굵게']].map(w => `<option value="${w[0]}" ${cfg.weight === w[0] ? 'selected' : ''}>${w[1]}</option>`).join('')}</select></div>
    <div class="row"><label>시간 표시</label><select data-cfg="h12" data-type="bool12"><option value="1" ${cfg.h12 ? 'selected' : ''}>오전/오후 12시간</option><option value="0" ${!cfg.h12 ? 'selected' : ''}>24시간</option></select></div>
    <div class="row"><label>조금씩 이동</label><label class="chip"><input type="checkbox" data-cfg="shift" data-type="bool" ${cfg.shift ? 'checked' : ''}> 화면 전체를 천천히 움직여요</label></div>
    <div class="row"><label>사람 없을 때 (${cfg.idleMin ? cfg.idleMin + '분 뒤' : '사용 안 함'})</label><input type="range" min="0" max="60" step="5" value="${cfg.idleMin}" data-cfg="idleMin" data-type="num"></div>
    <div class="row"><label>그때 동작</label><select data-cfg="idleAct">${actOpts(cfg.idleAct)}</select></div>
    <div class="row"><label>야간</label><label class="chip"><input type="checkbox" data-cfg="nightOn" data-type="bool" ${cfg.nightOn ? 'checked' : ''}> 사용</label><input type="time" data-cfg="nightStart" value="${cfg.nightStart}" style="flex:0 1 130px"> ~ <input type="time" data-cfg="nightEnd" value="${cfg.nightEnd}" style="flex:0 1 130px"></div>
    <div class="row"><label>야간 동작</label><select data-cfg="nightAct">${actOpts(cfg.nightAct)}</select></div>
    <p class="hint"><b>시계만 작게</b>는 이 앱 화면만 어둡게 하고 작은 시계가 돌아다녀요. 화면을 반으로 나눠 SmartThings 같은 다른 앱을 같이 띄웠다면 그쪽은 그대로 켜져 있어서 번인 걱정이 남아요. <b>화면 끄기</b>를 고르면 태블릿 전체가 꺼져서 다른 앱까지 지켜요. 이때는 태블릿 설정의 “화면 시간 제한”을 1~2분으로 맞춰 두세요. 꺼진 뒤에는 화면을 누르거나 전원 버튼을 눌러야 켜져요(꺼진 동안은 카메라도 멈춰요). 밝기는 태블릿의 “적응형 밝기”가 맡아요.</p>
  </div>

  <h2>4 · 보안</h2>
  <div class="card">
    <div class="row"><label>설정 비밀번호</label><input type="password" inputmode="numeric" id="newpin" placeholder="${cfg.pinHash ? '새 비밀번호로 바꾸기' : '숫자 4자리 이상 (선택)'}" style="flex:1 1 180px"><button class="btn" data-act="setpin">저장</button>${cfg.pinHash ? '<button class="btn dng" data-act="clearpin">해제</button>' : ''}</div>
  </div>
  </div>`;
  root.scrollTop = sc;
}
const actOpts = v => `<option value="dim" ${v === 'dim' ? 'selected' : ''}>시계만 작고 어둡게</option><option value="sleep" ${v === 'sleep' ? 'selected' : ''}>화면 끄기 (태블릿 전체)</option>`;

document.addEventListener('click', async e => {
  const act = e.target.closest('[data-act]');
  if (!act) return;
  const a = act.dataset.act;
  try {
    if (a === 'close') closeSettings();
    else if (a === 'geo') navigator.geolocation.getCurrentPosition(p => { cfg.lat = +p.coords.latitude.toFixed(4); cfg.lon = +p.coords.longitude.toFixed(4); if (!cfg.locName) cfg.locName = '현재 위치'; saveCfg(); renderSettings(); toast('위치를 저장했어요'); }, () => toast('위치를 가져오지 못했어요'), { timeout: 10000 });
    else if (a === 'setpin') { const v = $('#newpin').value.trim(); if (!/^\d{4,12}$/.test(v)) return toast('숫자 4자리 이상으로 해 주세요'); cfg.pinHash = await sha(v); await saveCfg(); renderSettings(); toast('비밀번호를 저장했어요'); }
    else if (a === 'clearpin') { cfg.pinHash = ''; await saveCfg(); renderSettings(); }
  } catch (er) { toast(er.message || String(er)); }
});
document.addEventListener('change', async e => {
  const t = e.target;
  if (!t.dataset.cfg) return;
  const k = t.dataset.cfg, ty = t.dataset.type;
  let v = t.value;
  if (ty === 'num') v = parseFloat(v); else if (ty === 'numnull') v = v === '' ? null : parseFloat(v);
  else if (ty === 'bool') v = t.checked; else if (ty === 'bool12') v = v === '1';
  cfg[k] = v; await saveCfg(); applyCfg(k);
  if (['dist', 'nearHold', 'scale', 'idleMin'].includes(k) || ty === 'bool12') renderSettings();
});
document.addEventListener('input', e => {
  const t = e.target;
  if (t.type === 'range' && t.dataset.cfg) { cfg[t.dataset.cfg] = parseFloat(t.value); if (t.dataset.cfg === 'scale') applyCfg('scale'); }
});

function applyCfg(k) {
  document.documentElement.style.setProperty('--ui', cfg.scale);
  document.documentElement.style.setProperty('--w', cfg.weight);
  if (!k || k === 'h12') { lastKey = ''; tickClock(); }
  if (!k || k === 'shift') drift();
  if (k === 'cameraOn') applyCamera();
  if (k === 'lat' || k === 'lon') loadWeather();
  evalMode();
}

/* ---------- 화면 누르면 설정 버튼 잠깐 표시 / 시계 길게 누르면 설정 ---------- */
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
  try { cfg = { ...DEF, ...((await DB.get('cfg')) || {}) }; } catch (e) { console.warn(e); }
  try { const w = JSON.parse(localStorage.getItem('wx') || 'null'); if (w) { S.wx = w; renderWeather(); } } catch {}
  applyCfg(); tickClock();
  setInterval(tickClock, 1000);
  setInterval(drift, 40000);
  setInterval(() => { if (document.body.classList.contains('calm')) roamCalm(); }, 70000);
  setInterval(loadWeather, 20 * 60000);
  setInterval(renderWeather, 5 * 60000);
  loadWeather(); keepAwake();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { S.lastActivity = Date.now(); if (!sleeping) keepAwake(); loadWeather(); if (cfg.cameraOn) applyCamera(); }
  });
  if (cfg.cameraOn) applyCamera();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
boot();
