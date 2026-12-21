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
      fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=1`).then(r => r.json()),
      fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=pm10,pm2_5&timezone=auto`).then(r => r.json()),
    ]);
    if (a.status !== 'fulfilled' || !a.value.current) throw new Error('weather');
    const w = a.value, air = b.status === 'fulfilled' ? b.value.current : null;
    S.wx = { at: Date.now(), t: w.current.temperature_2m, feel: w.current.apparent_temperature, code: w.current.weather_code,
      hi: w.daily.temperature_2m_max[0], lo: w.daily.temperature_2m_min[0], pop: w.daily.precipitation_probability_max[0],
      pm10: air?.pm10 ?? null, pm25: air?.pm2_5 ?? null };
    try { localStorage.setItem('wx', JSON.stringify(S.wx)); } catch {}
    renderWeather();
  } catch { renderWeather(); }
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
  let sub = `<span>체감 ${Math.round(w.feel)}°</span><span>최고 ${Math.round(w.hi)}° · 최저 ${Math.round(w.lo)}°</span>`;
  if (w.pop != null && w.pop >= 30) sub += `<span>강수 ${w.pop}%</span>`;
  if (g10) sub += `<b class="g${g10}">미세 ${GL[g10]}</b>`;
  if (g25) sub += `<b class="g${g25}">초미세 ${GL[g25]}</b>`;
  $('#wxSub').innerHTML = sub;
  $('#wxTip').textContent = tipFor(w);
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
  loadWeather(); keepAwake();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { S.lastActivity = Date.now(); if (!sleeping) keepAwake(); loadWeather(); if (cfg.cameraOn) applyCamera(); }
  });
  if (cfg.cameraOn) applyCamera();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
boot();
