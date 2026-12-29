/**
 * ============================================
 * Leave.gs - 연차 발생/사용/잔여 계산 + 관리자 설정
 * ============================================
 *
 * 예전에는 '연차계산' 시트 수식 결과를 읽었지만, 이제 앱이 직접 계산합니다.
 * 관리자는 웹앱의 '관리' 탭에서 아래 내용을 설정합니다.
 *
 *  - 연차 기준: 회계연도(1/1~12/31) 기준 고정 (2027년부터, 그 전은 입사일 기준)
 *  - 직원: 이름, 이메일, 입사일, 퇴사일, 본사근무(Y/N, 빈칸=Y)   → '직원관리' 시트 (앱이 자동 생성)
 *    본사 근무자만 앱에서 연차를 계산·표시함
 *  - 연차 조정: +/- 일수와 사유          → '연차조정' 시트 (앱이 자동 생성)
 *
 * [계산 규칙]
 *  입사일 기준 (기존 연차계산 시트와 동일)
 *   - 입사일부터 1년 단위 기간. 근속 1년 미만은 매월 1일(최대 11일)
 *   - 근속 n년: 15일 + 2년마다 1일 (최대 25일)
 *  회계연도 기준 (매년 1/1 발생)
 *   - 입사 1년 미만: 입사일부터 1년 동안 매월 1일 (최대 11일). 1/1에 리셋하지 않음
 *   - 입사 1년이 된 해: 1년 되는 날~12/31, 15 × (남은 일수 ÷ 그해 일수), 0.5일 단위 올림
 *   - 그 다음 해부터: 근속 n년(= 올해-입사연도-1 과 1/1 기준 만 근속 중 큰 값) → 15일 + 2년마다 1일 (최대 25일)
 *  공통
 *   - 사용: 승인된 '종일 연차'(주말·공휴일 제외) + 반차 0.5일, 기간 안에 든 날만
 *   - 남은 연차는 기간이 끝나면 소멸 (예외는 관리자가 '연차조정'으로 입력)
 */

const EMP_SHEET = "직원관리";
const ADJ_SHEET = "연차조정";
const EMP_HEADERS = ["이름", "이메일", "입사일", "퇴사일", "메모", "본사근무"];
const ADJ_HEADERS = ["id", "적용일", "이름", "일수", "사유", "등록자", "등록일시"];
const LEAVE_POLICY_KEY = "LEAVE_POLICY";
const LEAVE_MASTER_CACHE = "leave_master_v1";
const DEFAULT_LEAVE_POLICY = { basis: "FISCAL", fiscalFromYear: 2027 };

// ========== 관리자 API (클라이언트 호출) ==========

/** 관리 화면 데이터 */
function adminGetLeave(token) {
  const ctx = _requireAdmin_(token);
  return _adminView_(ctx);
}

/**
 * 직원 추가/수정
 * @param {object} e {origName?, name, email, joinDate, leaveDate, memo, hq}
 */
function adminSaveEmployee(token, e) {
  const ctx = _requireAdmin_(token);
  const name = String(e && e.name || "").trim();
  const email = String(e && e.email || "").trim().toLowerCase();
  const join = _parseDate_(e && e.joinDate);
  const leave = e && e.leaveDate ? _parseDate_(e.leaveDate) : null;
  if (!name) throw new Error("이름을 입력해 주세요.");
  if (!join) throw new Error("입사일을 입력해 주세요.");
  if (email && !EMAIL_REGEX.test(email)) throw new Error("이메일 형식이 올바르지 않습니다.");
  if (e.leaveDate && !leave) throw new Error("퇴사일 형식이 올바르지 않습니다.");

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = _empSheet_(null);
    const values = sh.getDataRange().getValues();
    const orig = String(e.origName || "").trim();
    const findRow = n => values.findIndex((r, i) => i > 0 && String(r[0]).trim() === n);
    const dup = findRow(name);
    const at = orig ? findRow(orig) : -1;
    if (dup > 0 && dup !== at) throw new Error(`'${name}' 직원이 이미 있습니다.`);
    // 본사 근무 여부는 목록의 스위치로 바꿈. 여기서는 값이 오면 반영, 안 오면 기존 값 유지 (신규는 Y)
    const hqVal = e.hq === false ? "N" : e.hq === true ? "Y" : (at > 0 && String(values[at][5] || "").trim()) || "Y";
    const row = [name, email, join, leave || "", String(e.memo || "").trim(), hqVal];
    if (String(values[0][5] || "").trim() !== EMP_HEADERS[5]) sh.getRange(1, 6).setValue(EMP_HEADERS[5]).setFontWeight("bold");
    if (at > 0) sh.getRange(at + 1, 1, 1, row.length).setValues([row]);
    else sh.appendRow(row);
    // 이름을 바꾼 경우 조정 내역의 이름도 함께 변경
    if (at > 0 && orig && orig !== name) {
      const adj = _adjSheet_();
      const av = adj.getDataRange().getValues();
      av.forEach((r, i) => { if (i > 0 && String(r[2]).trim() === orig) adj.getRange(i + 1, 3).setValue(name); });
    }
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  _invalidateLeaveMaster_();
  writeToLog(`Employee saved: ${name} by ${ctx.email}`);
  return _adminView_(ctx);
}

/** 본사 근무 여부만 바로 변경 (관리 탭 목록의 스위치) */
function adminSetHq(token, name, hq) {
  const ctx = _requireAdmin_(token);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = _empSheet_(null);
    const values = sh.getDataRange().getValues();
    const i = values.findIndex((r, k) => k > 0 && String(r[0]).trim() === String(name || "").trim());
    if (i < 1) throw new Error("직원을 찾을 수 없습니다.");
    if (String(values[0][5] || "").trim() !== EMP_HEADERS[5]) sh.getRange(1, 6).setValue(EMP_HEADERS[5]).setFontWeight("bold");
    sh.getRange(i + 1, 6).setValue(hq === false ? "N" : "Y");
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  _invalidateLeaveMaster_();
  writeToLog(`Employee HQ ${hq === false ? "N" : "Y"}: ${name} by ${ctx.email}`);
  return _adminView_(ctx);
}

/** 직원 삭제 (조정 내역은 남김) */
function adminDeleteEmployee(token, name) {
  const ctx = _requireAdmin_(token);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = _empSheet_(null);
    const values = sh.getDataRange().getValues();
    const i = values.findIndex((r, k) => k > 0 && String(r[0]).trim() === String(name || "").trim());
    if (i < 1) throw new Error("직원을 찾을 수 없습니다.");
    sh.deleteRow(i + 1);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  _invalidateLeaveMaster_();
  writeToLog(`Employee deleted: ${name} by ${ctx.email}`);
  return _adminView_(ctx);
}

/**
 * 연차 조정 추가 (+ 부여 / - 차감). 적용일이 속한 기간의 발생 연차에 더해짐
 * @param {object} a {name, date, days, reason}
 */
function adminAddAdjustment(token, a) {
  const ctx = _requireAdmin_(token);
  const name = String(a && a.name || "").trim();
  const date = _parseDate_(a && a.date);
  const days = Number(a && a.days);
  const reason = String(a && a.reason || "").trim();
  if (!name) throw new Error("직원을 선택해 주세요.");
  if (!date) throw new Error("적용일을 입력해 주세요.");
  if (!days || isNaN(days) || Math.abs(days) > 100 || Math.round(days * 2) !== days * 2) throw new Error("일수는 0.5일 단위로 입력해 주세요. (차감은 -)");
  if (!reason) throw new Error("사유를 입력해 주세요.");

  _adjSheet_().appendRow([Utilities.getUuid(), date, name, days, reason, ctx.email, new Date()]);
  SpreadsheetApp.flush();
  _invalidateLeaveMaster_();
  writeToLog(`Leave adjusted: ${name} ${days} (${reason}) by ${ctx.email}`);
  return _adminView_(ctx);
}

/** 연차 조정 삭제 */
function adminDeleteAdjustment(token, id) {
  const ctx = _requireAdmin_(token);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = _adjSheet_();
    const values = sh.getDataRange().getValues();
    const i = values.findIndex((r, k) => k > 0 && String(r[0]) === String(id));
    if (i < 1) throw new Error("조정 내역을 찾을 수 없습니다.");
    sh.deleteRow(i + 1);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  _invalidateLeaveMaster_();
  writeToLog(`Leave adjustment deleted: ${id} by ${ctx.email}`);
  return _adminView_(ctx);
}

// ========== 내부: 화면/조회 ==========

function _requireAdmin_(token) {
  const ctx = _ctx_(token);
  if (!ctx.isAdmin) throw new Error("관리자만 사용할 수 있습니다.");
  return ctx;
}

function _adminView_(ctx) {
  const manager = new SheetManager(_getResponseSheet());
  const rows = manager.data;
  const holidays = _getHolidays_();
  const master = _leaveMaster_(rows);
  const policy = master.policy;
  const today = _fmt_(new Date());

  // 회계연도 전환 전이면 전환일 기준 발생 예정도 보여줌
  const switchDate = policy.basis === "FISCAL" ? policy.fiscalFromYear + "-01-01" : "";
  const showNext = switchDate && switchDate > today;

  const employees = master.employees.map(emp => {
    if (emp.hq === false) return Object.assign({}, emp, { balance: null, adjustments: [], futureAdjustments: [] });
    const b = _calcBalance_(emp, rows, holidays, master, today);
    const out = Object.assign({}, emp, { balance: b });
    if (showNext) out.next = _calcBalance_(emp, rows, holidays, master, switchDate);
    out.adjustments = master.adjustments
      .filter(a => a.name === emp.name && b && a.date >= b.periodStart && a.date <= b.periodEnd)
      .sort((x, y) => x.date.localeCompare(y.date));
    out.futureAdjustments = master.adjustments
      .filter(a => a.name === emp.name && b && a.date > b.periodEnd)
      .sort((x, y) => x.date.localeCompare(y.date));
    return out;
  });

  // 신청 이력은 있는데 직원관리에 없는 사람 (등록 안내용)
  const known = {};
  master.employees.forEach(e => { known[e.name] = 1; if (e.email) known[e.email] = 1; });
  const unknown = {};
  rows.forEach(r => {
    const n = String(r.요청자 || "").trim(), em = String(r.이메일주소 || "").toLowerCase();
    if (n && !known[n] && !(em && known[em])) unknown[n] = em;
  });

  return {
    policy,
    switchDate: showNext ? switchDate : "",
    employees,
    unregistered: Object.keys(unknown).map(n => ({ name: n, email: unknown[n] })),
    today
  };
}

/** 로그인한 사용자의 잔여 연차 (이메일 → 이름 순으로 직원 찾기) */
function _myBalance_(email, name, rows, holidays) {
  try {
    const master = _leaveMaster_(rows);
    const emp = master.employees.find(e => e.email && e.email === email) ||
      master.employees.find(e => e.name === name);
    if (emp && emp.hq === false) return { hq: false };
    return emp ? _calcBalance_(emp, rows, holidays, master, _fmt_(new Date())) : null;
  } catch (e) {
    Logger.log(`⚠️ 잔여연차 계산 실패: ${e.message}`);
    return null;
  }
}

/** 연차 기준: 회계연도(1/1) 기준으로 고정. 적용 시작 연도만 스크립트 속성(LEAVE_POLICY)으로 바꿀 수 있음 */
function _leavePolicy_() {
  let year = DEFAULT_LEAVE_POLICY.fiscalFromYear;
  try {
    const p = JSON.parse(PropertiesService.getScriptProperties().getProperty(LEAVE_POLICY_KEY) || "null");
    if (p && Number(p.fiscalFromYear) >= 2000) year = Number(p.fiscalFromYear);
  } catch (e) {}
  return { basis: "FISCAL", fiscalFromYear: year };
}

/** 직원·조정·기준 (10분 캐시, 관리자 수정 시 즉시 비움) */
function _leaveMaster_(rows) {
  const cache = CacheService.getScriptCache();
  const cached = _json_(cache.get(LEAVE_MASTER_CACHE));
  if (cached) { cached.policy = _leavePolicy_(); return cached; }

  const employees = [];
  _empSheet_(rows).getDataRange().getValues().slice(1).forEach(r => {
    const name = String(r[0] || "").trim();
    if (!name) return;
    employees.push({
      name,
      email: String(r[1] || "").trim().toLowerCase(),
      joinDate: _fmt_(r[2] instanceof Date ? r[2] : _parseDate_(String(r[2] || "").trim())),
      leaveDate: _fmt_(r[3] instanceof Date ? r[3] : _parseDate_(String(r[3] || "").trim())),
      memo: String(r[4] || ""),
      hq: !/^(n|no|x|false|0|아니오|아니요|미해당)$/i.test(String(r[5] == null ? "" : r[5]).trim())
    });
  });

  const adjustments = [];
  const adj = getSheet_(ADJ_SHEET);
  if (adj) {
    adj.getDataRange().getValues().slice(1).forEach(r => {
      const date = _fmt_(r[1] instanceof Date ? r[1] : _parseDate_(String(r[1] || "")));
      if (!r[0] || !date) return;
      adjustments.push({ id: String(r[0]), date, name: String(r[2] || "").trim(), days: Number(r[3]) || 0,
        reason: String(r[4] || ""), by: String(r[5] || "") });
    });
  }

  const master = { employees, adjustments };
  try { cache.put(LEAVE_MASTER_CACHE, JSON.stringify(master), 600); } catch (e) {}
  master.policy = _leavePolicy_();
  return master;
}

function _invalidateLeaveMaster_() {
  try { CacheService.getScriptCache().remove(LEAVE_MASTER_CACHE); } catch (e) {}
}

/**
 * '직원관리' 시트. 없으면 만들고 '연차계산' 시트의 이름·입사일 + 신청 이력의 이메일로 채움
 * @param {Array|null} rows - 휴가요청내역 데이터 (이메일 채우기용, 없으면 시트에서 읽음)
 */
function _empSheet_(rows) {
  let sh = getSheet_(EMP_SHEET);
  if (sh) return sh;

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    sh = getSpreadsheet_().getSheetByName(EMP_SHEET);
    if (sh) return (getSheet_.cache[EMP_SHEET] = sh);

    if (!rows) rows = new SheetManager(_getResponseSheet()).data;
    const emailByName = {};
    rows.forEach(r => {
      const n = String(r.요청자 || "").trim(), em = String(r.이메일주소 || "").toLowerCase();
      if (n && em) emailByName[n] = em;   // 최근 신청 기준
    });

    const seed = [];
    const old = getSheet_(CONFIG.SHEETS.BALANCE);
    if (old) {
      const v = old.getDataRange().getValues();
      const hi = v.findIndex(r => r.some(x => String(x).trim() === "이름"));
      if (hi >= 0) {
        const h = v[hi].map(x => String(x).trim());
        const cn = h.indexOf("이름"), cj = h.indexOf("입사일");
        v.slice(hi + 1).forEach(r => {
          const n = String(r[cn] || "").trim();
          if (n) seed.push([n, emailByName[n] || "", r[cj] instanceof Date ? r[cj] : "", "", "", "Y"]);
        });
      }
    }

    sh = getSpreadsheet_().insertSheet(EMP_SHEET);
    sh.getRange(1, 1, 1, EMP_HEADERS.length).setValues([EMP_HEADERS]).setFontWeight("bold");
    if (seed.length) sh.getRange(2, 1, seed.length, EMP_HEADERS.length).setValues(seed);
    sh.getRange("C:D").setNumberFormat("yyyy-mm-dd");
    sh.setFrozenRows(1);
    getSheet_.cache[EMP_SHEET] = sh;
    writeToLog(`직원관리 시트 생성 (${seed.length}명)`);
    return sh;
  } finally {
    lock.releaseLock();
  }
}

function _adjSheet_() {
  let sh = getSheet_(ADJ_SHEET);
  if (sh) return sh;
  sh = getSpreadsheet_().insertSheet(ADJ_SHEET);
  sh.getRange(1, 1, 1, ADJ_HEADERS.length).setValues([ADJ_HEADERS]).setFontWeight("bold");
  sh.getRange("B:B").setNumberFormat("yyyy-mm-dd");
  sh.setFrozenRows(1);
  getSheet_.cache[ADJ_SHEET] = sh;
  return sh;
}

// ========== 내부: 계산 ==========

/**
 * 특정 날짜(at) 기준 연차
 * @returns {object|null} {basis, basisLabel, periodStart, periodEnd, granted, detail, adjust, used, remaining, joinDate, tenure}
 */
function _calcBalance_(emp, rows, holidays, master, at) {
  if (!emp || !emp.joinDate) return null;
  const J = emp.joinDate;
  const g = _leaveGrant_(J, at, master.policy);

  const adjust = master.adjustments
    .filter(a => a.name === emp.name && a.date >= g.periodStart && a.date <= g.periodEnd)
    .reduce((s, a) => s + a.days, 0);

  const used = _leaveUsed_(emp, rows, holidays, g.periodStart, g.periodEnd);
  const granted = _round1_(g.granted + adjust);

  return {
    basis: g.basis,
    basisLabel: g.label || (g.basis === "FISCAL" ? `${at.slice(0, 4)}년 회계연도` : "입사일 기준"),
    periodStart: g.periodStart,
    periodEnd: g.periodEnd,
    base: _round1_(g.granted),
    detail: g.detail,
    adjust: _round1_(adjust),
    granted,
    used: _round1_(used),
    remaining: _round1_(granted - used),
    joinDate: J,
    tenure: _tenureText_(J, at)
  };
}

/** 발생 연차와 기간 */
function _leaveGrant_(J, T, policy) {
  const Y = Number(T.slice(0, 4));
  const fiscal = policy.basis === "FISCAL" && Y >= Number(policy.fiscalFromYear);
  const anniv = _addMonths_(J, 12);   // 입사 1년 되는 날

  // 입사 1년 미만: 기준과 관계없이 입사일부터 1년 동안 매월 1일 (1/1에 리셋하지 않음)
  if (T >= J && T < anniv) {
    const m = Math.min(11, _fullMonths_(J, T));
    return { basis: "FIRST", label: "입사 1년 미만 (월차)", periodStart: J, periodEnd: _addDays_(anniv, -1),
      granted: m, detail: `월차 ${m}일 (입사 1년까지 매월 1일, 최대 11일)` };
  }

  if (!fiscal) {
    // 입사일 기준 (기존 연차계산 시트와 동일)
    const years = T < J ? 0 : _fullYears_(J, T);
    const start = T < J ? J : _addMonths_(J, 12 * years);
    let end = _addDays_(_addMonths_(start, 12), -1);
    // 회계연도 전환이 예정돼 있으면 입사일 기준 기간은 전환 전날(12/31)에 끝남
    const cut = policy.basis === "FISCAL" ? `${Number(policy.fiscalFromYear) - 1}-12-31` : "";
    if (cut && end > cut) end = cut;
    const base = years >= 1 ? _annualByYears_(years) : 0;
    return { basis: "HIRE", periodStart: start, periodEnd: end, granted: base, detail: `근속 ${years}년 → ${base}일` };
  }

  // 회계연도 기준
  const start = `${Y}-01-01`, end = `${Y}-12-31`;
  if (J > T) return { basis: "FISCAL", periodStart: start, periodEnd: end, granted: 0, detail: "입사 전" };

  // 입사 1년이 된 해: 1년 되는 날부터 12/31까지 남은 기간 비율만큼 (15일 × 남은 일수 ÷ 그해 일수, 0.5일 단위 올림)
  if (anniv.slice(0, 4) === String(Y)) {
    const yearDays = _daysBetween_(start, `${Y + 1}-01-01`);
    const rest = _daysBetween_(anniv, `${Y + 1}-01-01`);
    const prorate = Math.ceil(15 * rest / yearDays * 2) / 2;
    return { basis: "FISCAL", periodStart: anniv, periodEnd: end, granted: prorate,
      detail: `입사 1년 후 비례 ${prorate}일 (${rest}/${yearDays}일)` };
  }

  // 그 다음 해부터: 근속 n년 → 15일 + 2년마다 1일
  //   n = (올해 - 입사연도 - 1) 과 (1/1 기준 만 근속연수) 중 큰 값 (1월 1일 입사자도 불리하지 않게)
  const n = Math.max(1, Y - Number(J.slice(0, 4)) - 1, _fullYears_(J, start));
  const base = _annualByYears_(n);
  return { basis: "FISCAL", periodStart: start, periodEnd: end, granted: base, detail: `회계연도 근속 ${n}년 → ${base}일` };
}

/** 근속 n년(1 이상) 연차: 15일 + 2년마다 1일, 최대 25일 */
function _annualByYears_(n) {
  return Math.min(25, 15 + Math.floor((n - 1) / 2));
}

/** 기간 안의 승인된 연차 사용일수 */
function _leaveUsed_(emp, rows, holidays, ps, pe) {
  let used = 0;
  rows.forEach(r => {
    if (r.state !== STATES.APPROVED) return;
    const em = String(r.이메일주소 || "").toLowerCase();
    const nm = String(r.요청자 || "").trim();
    if (!((emp.email && em === emp.email) || nm === emp.name)) return;
    const sub = String(r.연차구분 || "");
    const s = _fmt_(r.휴가시작일자), e = _fmt_(r.휴가종료일자) || s;
    if (!s) return;
    if (sub.indexOf("반차") >= 0) {
      if (s >= ps && s <= pe) used += 0.5;
    } else if (sub === "종일 연차" || (!sub.trim() && (String(r.휴가구분 || "").trim() || "연차") === "연차")) {
      // 연차 구분이 비어 있는 예전 연차 행도 종일 연차로 셈 (연도별 사용 현황과 같은 기준)
      const a = s > ps ? s : ps, b = e < pe ? e : pe;
      if (a <= b) used += _leaveDays_(a, b, "종일 연차", holidays);
    }
  });
  return used;
}

/**
 * 연도별 휴가 사용 (1/1~12/31, 승인된 건만)
 * 연차: 종일(연차 구분이 비어 있는 예전 행 포함)은 주말·공휴일 제외 일수, 반차는 0.5
 * 그 밖의 휴가(경조휴가·병가·공가·기타)는 종류별 일수
 */
function _yearUsage_(emp, rows, holidays, year) {
  const ys = `${year}-01-01`, ye = `${year}-12-31`;
  const out = { year: Number(year), annual: 0, fullDays: 0, halfCount: 0, other: {}, otherTotal: 0 };
  rows.forEach(r => {
    if (r.state !== STATES.APPROVED) return;
    const em = String(r.이메일주소 || "").toLowerCase();
    const nm = String(r.요청자 || "").trim();
    if (!((emp.email && em === emp.email) || (emp.name && nm === emp.name))) return;
    const s = _fmt_(r.휴가시작일자), e = _fmt_(r.휴가종료일자) || s;
    if (!s) return;
    const type = String(r.휴가구분 || "").trim() || "연차";
    const sub = String(r.연차구분 || "");
    if (type === "연차" && sub.indexOf("반차") >= 0) {
      if (s >= ys && s <= ye) { out.annual += 0.5; out.halfCount++; }
      return;
    }
    const a = s > ys ? s : ys, b = e < ye ? e : ye;
    if (a > b) return;
    const n = _leaveDays_(a, b, "종일 연차", holidays);
    if (type === "연차") { out.annual += n; out.fullDays += n; }
    else { out.other[type] = (out.other[type] || 0) + n; out.otherTotal += n; }
  });
  return out;
}

/** 관리자: 연도별 직원 휴가 사용 현황 */
function adminYearUsage(token, year) {
  _requireAdmin_(token);
  const y = Number(year) || Number(_fmt_(new Date()).slice(0, 4));
  const rows = new SheetManager(_getResponseSheet()).data;
  const holidays = _getHolidays_();
  const master = _leaveMaster_(rows);
  return {
    year: y,
    list: master.employees.map(e => Object.assign({ name: e.name, email: e.email, hq: e.hq !== false,
      retired: !!(e.leaveDate && e.leaveDate < `${y}-01-01`) }, _yearUsage_(e, rows, holidays, y)))
      .filter(x => !x.retired)
  };
}

// ---- 날짜 계산 ('yyyy-MM-dd' 문자열) ----
function _ymd_(s) { return s.split("-").map(Number); }
function _iso_(y, m, d) { return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`; }

/** EDATE: k개월 뒤 (말일 보정) */
function _addMonths_(s, k) {
  const [y, m, d] = _ymd_(s);
  const t = (y * 12 + (m - 1)) + k;
  const ny = Math.floor(t / 12), nm = t % 12 + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return _iso_(ny, nm, Math.min(d, last));
}
function _addDays_(s, k) {
  const [y, m, d] = _ymd_(s);
  const dt = new Date(Date.UTC(y, m - 1, d + k));
  return _iso_(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}
function _daysBetween_(a, b) {
  const [y1, m1, d1] = _ymd_(a), [y2, m2, d2] = _ymd_(b);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}
/** 만 개월 수 (DATEDIF "M") */
function _fullMonths_(a, b) {
  const [y1, m1, d1] = _ymd_(a), [y2, m2, d2] = _ymd_(b);
  let n = (y2 - y1) * 12 + (m2 - m1);
  if (d2 < d1) n--;
  return Math.max(0, n);
}
function _fullYears_(a, b) { return Math.floor(_fullMonths_(a, b) / 12); }

/** 근속 표시 (기존 시트와 같이 오늘 포함: DATEDIF(입사일, 오늘+1)) */
function _tenureText_(J, T) {
  if (T < J) return "0년 0개월 0일";
  const T1 = _addDays_(T, 1);
  const months = _fullMonths_(J, T1);
  const anchor = _addMonths_(J, months);
  return `${Math.floor(months / 12)}년 ${months % 12}개월 ${_daysBetween_(anchor, T1)}일`;
}
function _round1_(n) { return Math.round(n * 10) / 10; }
