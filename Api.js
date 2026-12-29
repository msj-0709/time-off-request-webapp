/**
 * ============================================
 * Api.gs - 웹앱(Index.html)에서 호출하는 서버 API
 * ============================================
 *
 * 클라이언트에서 google.script.run 으로 호출합니다.
 * 모든 함수의 첫 인자는 로그인 토큰(Auth.js)입니다.
 * (이름이 '_' 로 끝나는 함수는 클라이언트에서 호출 불가)
 *
 * 주의: google.script.run 은 Date 객체를 반환할 수 없으므로
 *       모든 날짜는 'yyyy-MM-dd' 문자열로 변환해서 내려줍니다.
 */

const LEAVE_SUB_TYPES = ["종일 연차", "오전 반차", "오후 반차"];
const DEFAULT_LEAVE_TYPES = "연차,경조휴가,병가,공가,기타";

/**
 * 앱 최초 로딩 시 필요한 모든 데이터
 */
function getBootstrap(token) {
  const ctx = _ctx_(token);
  return _bootstrap_(ctx, new SheetManager(_getResponseSheet()), {});
}

/**
 * 화면 데이터 생성
 * 쓰기 작업 직후에는 이미 메모리에 있는 manager 를 재사용해 시트를 다시 읽지 않는다.
 *
 * @param {object} ctx - {email, isAdmin}
 * @param {SheetManager} manager
 * @param {object} opts - refresh: 클라이언트에 백그라운드 새로고침 요청
 */
function _bootstrap_(ctx, manager, opts) {
  const rows = manager.data;
  const holidays = _getHolidays_();
  const nameMap = _emailNameMap_(rows);

  const myName = nameMap[ctx.email] || "";
  const dtos = rows.map(r => _toDto_(r, holidays));

  const mine = dtos
    .filter(r => r.email === ctx.email)
    .map(r => Object.assign(r, { actorName: r.actor ? (nameMap[String(r.actor).toLowerCase()] || r.actor) : "" }))
    .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));

  const inbox = dtos
    .filter(r => r.state === STATES.PENDING && r.id &&
      r.approver === ctx.email)   // 내가 승인자로 지정된 신청만
    .sort((a, b) => a.start.localeCompare(b.start));

  // 캘린더에서 지난 3개월까지 볼 수 있도록
  const fromDate = _fmt_(new Date(new Date().getFullYear(), new Date().getMonth() - 3, 1));
  const team = dtos
    .filter(r => (r.state === STATES.APPROVED || r.state === STATES.PENDING) && r.end >= fromDate)
    .sort((a, b) => a.start.localeCompare(b.start))
    .map(r => ({ name: r.name, type: r.type, sub: r.sub, start: r.start, end: r.end, state: r.state, days: r.days, mine: r.email === ctx.email }));

  const pendingDays = mine
    .filter(r => r.state === STATES.PENDING && r.type === "연차")
    .reduce((s, r) => s + r.days, 0);

  return {
    user: { email: ctx.email, name: myName, isAdmin: ctx.isAdmin },
    approvers: _getApprovers_(rows, nameMap, ctx.email),
    leaveTypes: String(SETTINGS.LEAVE_TYPES || DEFAULT_LEAVE_TYPES).split(",").map(s => s.trim()).filter(Boolean),
    subTypes: LEAVE_SUB_TYPES,
    // 잔여 연차는 메모리의 신청 데이터로 바로 계산 (Leave.js) → 추가 시트 읽기 없음 (직원·조정은 캐시)
    balance: _myBalance_(ctx.email, myName, rows, holidays),
    yearUsage: _myYearUsage_(ctx.email, myName, rows, holidays),
    refresh: !!opts.refresh,
    pendingDays,
    holidays: Object.keys(holidays),
    holidayNames: holidays,
    mine,
    inbox,
    team,
    today: _fmt_(new Date())
  };
}

/**
 * 휴가 신청
 * @param {object} form {name, approver, start, end, type, sub, reason}
 */
function submitRequest(token, form) {
  const ctx = _ctx_(token);

  const name = String(form.name || "").trim();
  const approver = Utils.extractEmail(form.approver);
  const type = String(form.type || "").trim();
  let sub = String(form.sub || "").trim();
  const start = _parseDate_(form.start);
  const end = _parseDate_(form.end);

  if (!name) throw new Error("이름을 입력해 주세요.");
  if (!approver) throw new Error("승인자를 선택해 주세요.");
  if (approver.toLowerCase() === ctx.email) throw new Error("본인을 승인자로 지정할 수 없습니다.");
  if (!start || !end) throw new Error("휴가 기간을 입력해 주세요.");
  if (end < start) throw new Error("종료일이 시작일보다 빠릅니다.");
  if (!type) throw new Error("휴가 구분을 선택해 주세요.");

  if (type === "연차") {
    if (LEAVE_SUB_TYPES.indexOf(sub) < 0) throw new Error("연차 구분을 선택해 주세요.");
    if (sub !== "종일 연차" && start.getTime() !== end.getTime()) {
      throw new Error("반차는 하루만 신청할 수 있습니다.");
    }
  } else {
    sub = "해당 없음";
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let manager;
  try {
    manager = new SheetManager(_getResponseSheet());

    // 본인 기존 신청과 기간 중복 체크
    const s = _fmt_(start), e = _fmt_(end);
    const overlap = manager.data.find(r =>
      String(r.이메일주소 || "").toLowerCase() === ctx.email &&
      (r.state === STATES.PENDING || r.state === STATES.APPROVED) &&
      _fmt_(r.휴가시작일자) <= e && _fmt_(r.휴가종료일자) >= s &&
      // 같은 날 오전/오후 반차는 허용
      !(String(r.연차구분).indexOf("반차") >= 0 && sub.indexOf("반차") >= 0 && r.연차구분 !== sub)
    );
    if (overlap) {
      throw new Error(`이미 같은 기간에 신청한 휴가가 있습니다 (${_fmt_(overlap.휴가시작일자)} ~ ${_fmt_(overlap.휴가종료일자)}).`);
    }

    // 남은 연차가 없으면 일반 연차는 신청 불가 (경조휴가·병가·공가·기타는 항상 가능)
    if (type === "연차") _checkLeaveAvailable_(ctx, name, manager.data, s);

    const row = manager.appendRequest({
      이메일주소: ctx.email,
      요청자: name,
      승인자: approver,
      휴가시작일자: start,
      휴가종료일자: end,
      휴가구분: type,
      연차구분: sub,
      휴가사유: String(form.reason || "").trim()
    });

    Object.assign(row, SheetManager._buildApprovalUrls(row.identifier));
    row.appurl = CONFIG.WEB_APP_URL;
    EmailService.sendPendingEmail(row);

    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  writeToLog(`App Submitted: ${name} ${_fmt_(start)}~${_fmt_(end)}`);

  return _bootstrap_(ctx, manager, {});
}

/** 승인 (앱 내 승인함) */
function approveRequest(token, id) {
  return _decide_(token, id, STATES.APPROVED);
}

/** 반려 (앱 내 승인함) */
function denyRequest(token, id, reason) {
  return _decide_(token, id, STATES.DENIED, reason);
}

/**
 * 본인 신청 취소
 * - PENDING: 바로 취소
 * - APPROVED: 휴가 시작 전이면 캘린더 일정 삭제 후 취소
 */
function cancelRequest(token, id) {
  const ctx = _ctx_(token);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let manager, row, wasApproved;
  try {
    manager = new SheetManager(_getResponseSheet());
    row = manager.findById(id);
    if (!row) throw new Error("해당 신청을 찾을 수 없습니다.");
    if (String(row.이메일주소 || "").toLowerCase() !== ctx.email && !ctx.isAdmin) {
      throw new Error("본인 신청만 취소할 수 있습니다.");
    }
    wasApproved = row.state === STATES.APPROVED;
    manager.cancel(id, ctx.email);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  writeToLog(`App Cancelled: ${row.요청자}`);

  return _bootstrap_(ctx, manager, {});
}

// ========== Private ==========

/** 올해 내 휴가 사용 (직원관리에 있으면 그 이름·이메일, 없으면 로그인 정보로) */
function _myYearUsage_(email, name, rows, holidays) {
  try {
    const emp = _leaveMaster_(rows).employees.find(e => e.email && e.email === email) || { email, name };
    return _yearUsage_(emp, rows, holidays, _fmt_(new Date()).slice(0, 4));
  } catch (e) {
    return null;
  }
}

/** 연차 신청 가능 여부: 현재 연차 기간 안의 신청인데 (잔여 - 승인 대기) ≤ 0 이면 거절 */
function _checkLeaveAvailable_(ctx, name, rows, start) {
  const holidays = _getHolidays_();
  const myName = _emailNameMap_(rows)[ctx.email] || name;
  const b = _myBalance_(ctx.email, myName, rows, holidays);
  if (!b || b.hq === false || typeof b.remaining !== "number") return;   // 연차 관리 대상이 아니면 검사 안 함
  if (b.periodEnd && start > b.periodEnd) return;                        // 다음 기간 신청은 검사 안 함
  const pending = rows
    .filter(r => String(r.이메일주소 || "").toLowerCase() === ctx.email && r.state === STATES.PENDING && String(r.휴가구분 || "").trim() === "연차")
    .map(r => _toDto_(r, holidays))
    .reduce((sum, r) => sum + (r.days || 0), 0);
  const available = Math.round((b.remaining - pending) * 10) / 10;
  if (available <= 0) {
    throw new Error(`남은 연차가 없어 연차를 신청할 수 없습니다. (사용 가능 ${b.remaining}일` +
      (pending ? `, 승인 대기 ${pending}일` : "") + `)\n경조휴가·병가·공가·기타는 신청할 수 있습니다.`);
  }
}

function _decide_(token, id, state, reason) {
  const ctx = _ctx_(token);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let manager, row;
  try {
    manager = new SheetManager(_getResponseSheet());
    row = manager.findById(id);
    if (!row) throw new Error("해당 신청을 찾을 수 없습니다.");

    const approver = (Utils.extractEmail(row.승인자) || "").toLowerCase();
    if (approver !== ctx.email) {   // 지정된 승인자만 승인/반려 (관리자도 대신 못 함)
      throw new Error("이 신청의 승인자가 아닙니다.");
    }

    if (state === STATES.APPROVED) manager.approve(id, ctx.email);
    else manager.deny(id, ctx.email, reason);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  writeToLog(`App ${state}: ${row.요청자}`);

  return _bootstrap_(ctx, manager, {});
}

function _ctx_(token) {
  const email = _requireUser_(token);
  // 쉼표·세미콜론·공백·줄바꿈 어느 것으로 구분해도 인식
  let admins = String(SETTINGS.ADMIN_EMAILS || "")
    .split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  // ADMIN_EMAILS 를 아직 정하지 않았으면 앱을 배포한 계정(스크립트 소유자)을 관리자로
  if (admins.length === 0) {
    try { admins = [String(Session.getEffectiveUser().getEmail() || "").toLowerCase()].filter(Boolean); } catch (e) {}
  }
  return {
    email,
    isAdmin: !!email && admins.indexOf(email) >= 0
  };
}

function _toDto_(r, holidays) {
  const start = _fmt_(r.휴가시작일자);
  const end = _fmt_(r.휴가종료일자);
  const sub = r.연차구분 ? String(r.연차구분) : "";
  return {
    id: r.identifier || "",
    name: String(r.요청자 || ""),
    email: String(r.이메일주소 || "").toLowerCase(),
    approver: (Utils.extractEmail(r.승인자) || "").toLowerCase(),
    start,
    end,
    type: String(r.휴가구분 || ""),
    sub,
    state: String(r.state || ""),
    actor: String(r.actor || ""),
    reason: String(r.휴가사유 || ""),
    decidedAt: r.처리일시 instanceof Date ? Utilities.formatDate(r.처리일시, CONFIG.TIMEZONE, "yyyy-MM-dd HH:mm") : "",
    denyReason: String(r.반려사유 || ""),
    createdAt: r.타임스탬프 instanceof Date
      ? Utilities.formatDate(r.타임스탬프, CONFIG.TIMEZONE, "yyyy-MM-dd HH:mm") : "",
    days: _leaveDays_(start, end, sub, holidays)
  };
}

/** 연차 사용일수 계산 (반차 0.5, 그 외 주말·공휴일 제외 영업일) */
function _leaveDays_(start, end, sub, holidays) {
  if (!start || !end) return 0;
  if (sub.indexOf("반차") >= 0) return 0.5;
  let count = 0;
  const d = _parseDate_(start);
  const last = _parseDate_(end);
  while (d <= last) {
    const day = d.getDay();
    if (day !== 0 && day !== 6 && !holidays[_fmt_(d)]) count++;
    d.setDate(d.getDate() + 1);
  }
  return count;
}

/**
 * 이메일 → 이름
 * 1) 회사 디렉터리(People API) 이름  2) 휴가 신청 이력의 요청자 이름 (우선)
 * 신청 이력 이름을 우선하는 이유: 연차계산 시트의 이름과 일치해야 잔여 연차를 찾을 수 있음
 */
function _emailNameMap_(rows) {
  const map = Object.assign({}, _directoryNames_());
  rows.forEach(r => {
    const email = String(r.이메일주소 || "").toLowerCase();
    if (email && r.요청자) map[email] = String(r.요청자).trim();
  });
  // 관리 탭 '직원관리'에 등록된 이름이 가장 우선 (신청 이력이 없는 사람도 이름 표시)
  try {
    _leaveMaster_(rows).employees.forEach(e => { if (e.email && e.name) map[e.email] = e.name; });
  } catch (e) {}
  return map;
}

/**
 * 회사 디렉터리에서 이메일 → 이름 (6시간 캐시)
 * People API 실패 시 빈 객체 (신청 이력 이름만 사용)
 */
function _directoryNames_() {
  const cache = CacheService.getScriptCache();
  const cached = _json_(cache.get("dir_names"));
  if (cached) return cached;

  const map = {};
  try {
    let pageToken = null;
    do {
      const params = {
        readMask: "names,emailAddresses",
        sources: ["DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE"],
        pageSize: 1000
      };
      if (pageToken) params.pageToken = pageToken;
      const res = People.People.listDirectoryPeople(params);
      (res.people || []).forEach(p => {
        const name = p.names && p.names[0] && p.names[0].displayName;
        if (!name) return;
        (p.emailAddresses || []).forEach(e => {
          if (e.value) map[String(e.value).toLowerCase()] = String(name).trim();
        });
      });
      pageToken = res.nextPageToken;
    } while (pageToken);
    cache.put("dir_names", JSON.stringify(map), 21600);
  } catch (e) {
    Logger.log(`⚠️ 디렉터리 이름 조회 실패: ${e.message}`);
  }
  return map;
}

/**
 * 승인자 목록
 * __Settings 의 APPROVER_LIST (쉼표 구분 이메일)가 있으면 사용, 없으면 과거 승인자 목록
 */
function _getApprovers_(rows, nameMap, myEmail) {
  let emails = String(SETTINGS.APPROVER_LIST || "")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);

  if (emails.length === 0) {
    const count = {};
    rows.forEach(r => {
      const e = (Utils.extractEmail(r.승인자) || "").toLowerCase();
      if (e) count[e] = (count[e] || 0) + 1;
    });
    emails = Object.keys(count).sort((a, b) => count[b] - count[a]);
  }

  return emails
    .filter(e => e !== myEmail)
    .map(e => ({ email: e, label: nameMap[e] ? `${nameMap[e]} (${e})` : e }));
}

const HOLIDAY_CACHE_SEC = 21600;    // 6시간

/** 데이터 시트의 공휴일 (E열 날짜, F열 이름) → { 'yyyy-MM-dd': '공휴일명' } */
function _getHolidays_() {
  const cache = CacheService.getScriptCache();
  const cached = _json_(cache.get("holidays_v1"));
  if (cached) return cached;

  const map = {};
  try {
    const sh = getSheet_(CONFIG.SHEETS.HOLIDAYS);
    if (!sh || sh.getLastRow() < 3) return map;
    sh.getRange(3, 5, sh.getLastRow() - 2, 2).getValues().forEach(([v, name]) => {
      if (!(v instanceof Date)) return;
      // 신정 행은 이름 칸에 날짜가 들어가 있는 경우가 있어 보정
      const label = name instanceof Date ? "신정" : String(name || "").trim();
      map[_fmt_(v)] = label || "공휴일";
    });
    cache.put("holidays_v1", JSON.stringify(map), HOLIDAY_CACHE_SEC);
  } catch (e) {
    Logger.log(`⚠️ 공휴일 조회 실패: ${e.message}`);
  }
  return map;
}

function _fmt_(v) {
  if (!v) return "";
  if (typeof v === "string") return v;
  if (!(v instanceof Date) || isNaN(v.getTime())) return "";
  return Utilities.formatDate(v, CONFIG.TIMEZONE, "yyyy-MM-dd");
}

function _parseDate_(s) {
  if (s instanceof Date) return new Date(s.getTime());
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

/**
 * 관리자 권한 진단 (앱 상단 '권한 확인')
 * 설정 캐시를 비우고 __Settings 시트를 직접 읽어 결과를 알려줌. 다른 관리자 이메일은 노출하지 않음
 */
function diagnoseAdmin(token) {
  const email = _requireUser_(token);
  try { CacheService.getScriptCache().remove("settings_v3"); } catch (e) {}

  const out = { email, version: "diag-1", sheetFound: false, rowFound: false, valueKind: "", count: 0, listed: false, cachedListed: false };
  out.cachedListed = String(SETTINGS.ADMIN_EMAILS || "").toLowerCase().split(/[\s,;]+/).indexOf(email) >= 0;
  try {
    const sh = getSheet_(CONFIG.SHEETS.SETTINGS);
    out.sheetFound = !!sh;
    if (sh) {
      const values = sh.getDataRange().getValues();
      const row = values.find(r => String(r[0] || "").trim().toUpperCase() === "ADMIN_EMAILS");
      if (row) {
        out.rowFound = true;
        out.keyExact = String(row[0]) === "ADMIN_EMAILS";
        const v = row[1];
        out.valueKind = v instanceof Date ? "date" : typeof v;
        const list = row.slice(1).map(x => String(x == null ? "" : x)).join(",")
          .toLowerCase().split(/[\s,;]+/).map(s => s.trim()).filter(s => s.indexOf("@") > 0);
        out.count = list.length;
        out.listed = list.indexOf(email) >= 0;
        if (!out.listed) out.nearest = list.filter(s => s.split("@")[0] === email.split("@")[0]);
      }
    }
  } catch (e) {
    out.error = e.message;
  }
  return out;
}
