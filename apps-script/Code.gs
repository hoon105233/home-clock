/**
 * 우리 집 시계 — 구글 캘린더 중계 스크립트
 *
 * 설치:
 *  1) https://script.google.com 에서 새 프로젝트를 만들고 이 코드를 붙여 넣어요.
 *  2) 아래 SECRET_KEY 를 길고 아무도 모르는 글자로 바꿔요. (설정 화면의 “비밀 키”와 같아야 해요)
 *  3) 왼쪽 톱니(프로젝트 설정)에서 시간대를 “Asia/Seoul”로 맞춰요.
 *  4) 배포 > 새 배포 > 유형 “웹 앱” > 실행 사용자 “나” > 액세스 권한 “모든 사용자” > 배포.
 *     처음 한 번 권한 허용 화면이 나오면 허용해요.
 *  5) 나온 “웹 앱 URL”을 우리 집 시계 설정의 “연결 주소”에 넣어요.
 *
 * 주의: 주소와 키를 아는 사람은 일정 제목을 읽을 수 있어요. 남에게 알려 주지 마세요.
 *       코드를 고친 뒤에는 “배포 관리 > 수정 > 새 버전”으로 다시 배포해야 반영돼요.
 */
const SECRET_KEY = '여기에-아무도-모르는-긴-글자를-넣으세요';

function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    if (!SECRET_KEY || SECRET_KEY.indexOf('여기에') === 0) return out({ error: 'Code.gs의 SECRET_KEY를 먼저 바꿔 주세요' });
    if (p.key !== SECRET_KEY) return out({ error: '키가 맞지 않아요' });
    if (p.action === 'calendars') return out({ calendars: listCalendars() });
    if (p.action === 'events') return out({ events: listEvents(String(p.ids || '').split('|').filter(Boolean), Number(p.from), Number(p.to)) });
    return out({ error: '알 수 없는 요청' });
  } catch (err) {
    return out({ error: String(err && err.message || err) });
  }
}

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function listCalendars() {
  const own = CalendarApp.getAllCalendars();
  const seen = {};
  const res = [];
  own.forEach(function (c) {
    if (seen[c.getId()]) return;
    seen[c.getId()] = 1;
    res.push({
      id: c.getId(),
      name: c.getName(),
      color: c.getColor(),
      primary: c.isMyPrimaryCalendar(),
      owned: c.isOwnedByMe()
    });
  });
  return res;
}

function listEvents(ids, fromMs, toMs) {
  const tz = Session.getScriptTimeZone();
  const from = new Date(fromMs), to = new Date(toMs);
  const res = [];
  ids.forEach(function (id) {
    const cal = CalendarApp.getCalendarById(id);
    if (!cal) return;
    cal.getEvents(from, to).forEach(function (ev) {
      const row = { calId: id, title: ev.getTitle(), loc: ev.getLocation() || '' };
      if (ev.isAllDayEvent()) {
        row.allDay = true;
        row.startDate = Utilities.formatDate(ev.getAllDayStartDate(), tz, 'yyyy-MM-dd');
        row.endDate = Utilities.formatDate(ev.getAllDayEndDate(), tz, 'yyyy-MM-dd');
      } else {
        row.allDay = false;
        row.start = ev.getStartTime().getTime();
        row.end = ev.getEndTime().getTime();
      }
      res.push(row);
    });
  });
  return res;
}
