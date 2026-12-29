/**
 * ============================================
 * Jobs.gs - 하루 한 번 자동 작업 + 관리자 도구
 * ============================================
 *
 * 트리거(추가 권한)를 쓰지 않고, 앱이 열릴 때 클라이언트가 runDailyJobs() 를 조용히 호출하면
 * 그날 처음 한 번만(오전 9시 이후) 실행됩니다.
 *
 *  1) 오래 대기 중인 신청 알림: 신청 후 3일 넘게 처리되지 않은 건을 승인자에게 다시 알림 (3일 간격)
 *  2) 연차 사용 촉진 안내: 매년 7/1(1차), 10/1(2차)에 잔여 연차가 있는 본사 직원에게 안내 메일
 *     __Settings 로 바꿀 수 있음: LEAVE_PROMO_DATES (예: 07-01,10-01), LEAVE_PROMO_MIN_DAYS (기본 1)
 *     발송 기록은 '연차촉진기록' 시트에 남음
 *
 * 관리자 도구: adminSendPromo (안내 메일 지금 발송), adminEmailReport (연차 현황 CSV 메일)
 */

const JOBS_LAST_KEY = "jobs_last_run";
const STALE_DAYS = 3;
const PROMO_LOG_SHEET = "연차촉진기록";

/** 클라이언트가 앱을 열 때 조용히 호출 (응답을 기다리지 않음) */
function runDailyJobs(token) {
  _requireUser_(token);
  const now = new Date();
  const today = _fmt_(now);
  const hour = Number(Utilities.formatDate(now, CONFIG.TIMEZONE, "H"));
  const props = PropertiesService.getScriptProperties();
  if (hour < 9 || props.getProperty(JOBS_LAST_KEY) === today) return { ran: false };

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return { ran: false };
  try {
    if (props.getProperty(JOBS_LAST_KEY) === today) return { ran: false };
    props.setProperty(JOBS_LAST_KEY, today);   // 실패해도 같은 날 다시 돌지 않도록 먼저 기록
  } finally {
    lock.releaseLock();
  }

  const out = { ran: true, reminded: 0, promo: 0 };
  try { out.reminded = _remindStale_(today); } catch (e) { Logger.log(`⚠️ 대기 알림 실패: ${e.message}`); }
  try { out.promo = _autoPromo_(today); } catch (e) { Logger.log(`⚠️ 연차 촉진 안내 실패: ${e.message}`); }
  writeToLog(`Daily jobs ${today}: reminded=${out.reminded}, promo=${out.promo}`);
  return out;
}

// ========== 1) 오래 대기 중인 신청 알림 ==========

function _remindStale_(today) {
  const manager = new SheetManager(_getResponseSheet());
  const holidays = _getHolidays_();
  const props = PropertiesService.getScriptProperties();
  const nameMap = _emailNameMap_(manager.data);
  const limit = Date.now() - STALE_DAYS * 86400000;
  const oldest = _addDays_(today, -30);

  const byApprover = {};
  manager.data.forEach(r => {
    if (r.state !== STATES.PENDING || !r.identifier || !(r.타임스탬프 instanceof Date)) return;
    if (r.타임스탬프.getTime() > limit) return;
    const d = _toDto_(r, holidays);
    if (!d.approver || d.end < oldest) return;
    if (!d.approver.endsWith("@" + CONFIG.ANNOUNCEMENT_DOMAIN)) return;   // 회사 메일로 지정된 승인자만
    const key = "remind_" + d.id;
    const last = Number(props.getProperty(key) || 0);
    if (last && last > limit) return;   // 3일 안에 이미 알림
    (byApprover[d.approver] = byApprover[d.approver] || []).push(d);
  });

  let count = 0;
  Object.keys(byApprover).forEach(approver => {
    const list = byApprover[approver];
    const rowsHtml = list.map(d =>
      `<tr><td style="padding:6px 8px">${Utils.escapeHtml(d.name)}</td>` +
      `<td style="padding:6px 8px">${Utils.escapeHtml(d.type)}${d.sub && d.sub !== "해당 없음" ? " · " + Utils.escapeHtml(d.sub) : ""}</td>` +
      `<td style="padding:6px 8px">${d.start}${d.end !== d.start ? " ~ " + d.end : ""}</td>` +
      `<td style="padding:6px 8px;color:#777">${d.createdAt.slice(0, 10)} 신청</td></tr>`).join("");
    const body =
      `<div style="font-family:'Malgun Gothic',sans-serif;max-width:520px;border:1px solid #eee;border-radius:12px;padding:22px;color:#333">` +
      `<h2 style="margin:0 0 10px;color:#e67700">⏰ 승인 대기 중인 휴가 신청이 있습니다</h2>` +
      `<p>${Utils.escapeHtml(nameMap[approver] || approver)}님, 아래 신청이 ${STALE_DAYS}일 넘게 처리되지 않았습니다.</p>` +
      `<table style="border-collapse:collapse;font-size:14px;width:100%;background:#f8f9fa;border-radius:8px">${rowsHtml}</table>` +
      `<p style="text-align:center;margin-top:18px"><a href="${CONFIG.WEB_APP_URL}" style="display:inline-block;background:#1a73e8;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold">앱에서 승인하기</a></p>` +
      `<p style="font-size:12px;color:#999">처리될 때까지 ${STALE_DAYS}일마다 다시 알려드립니다.</p></div>`;
    try {
      MailApp.sendEmail(approver, `[휴가 승인 대기] ${list.length}건이 처리를 기다리고 있습니다`, "", { htmlBody: body });
      list.forEach(d => props.setProperty("remind_" + d.id, String(Date.now())));
      count += list.length;
    } catch (e) {
      Logger.log(`❌ 대기 알림 메일 실패 (${approver}): ${e.message}`);
    }
  });
  return count;
}

// ========== 2) 연차 사용 촉진 안내 ==========

function _promoDates_() {
  const raw = String(SETTINGS.LEAVE_PROMO_DATES || "07-01,10-01");
  return raw.split(/[\s,;]+/).map(s => s.trim()).filter(s => /^\d{2}-\d{2}$/.test(s)).sort();
}

/** 올해 발송일이 지났고 아직 안 보낸 차수가 있으면 발송 (발송일 이후 14일 안에만) */
function _autoPromo_(today) {
  const year = today.slice(0, 4);
  const props = PropertiesService.getScriptProperties();
  let sent = 0;
  _promoDates_().forEach((md, i) => {
    const date = `${year}-${md}`;
    const key = `promo_${year}_${i + 1}`;
    if (today < date || today > _addDays_(date, 14) || props.getProperty(key)) return;
    props.setProperty(key, today);
    sent += _sendPromo_(`${i + 1}차`, "자동").length;
  });
  return sent;
}

/** 관리자: 잔여 연차 안내 메일을 지금 발송 */
function adminSendPromo(token) {
  const ctx = _requireAdmin_(token);
  const list = _sendPromo_("수동", ctx.email);
  writeToLog(`Promo sent manually by ${ctx.email}: ${list.length}`);
  return { sent: list.length, names: list };
}

/** 안내 대상: 본사 근무, 재직 중, 이메일 있음, 입사 1년 이상, 잔여 ≥ 최소 일수 */
function _promoTargets_() {
  const manager = new SheetManager(_getResponseSheet());
  const rows = manager.data;
  const holidays = _getHolidays_();
  const master = _leaveMaster_(rows);
  const today = _fmt_(new Date());
  const min = Number(SETTINGS.LEAVE_PROMO_MIN_DAYS || 1) || 1;
  return master.employees
    .filter(e => e.hq !== false && e.email && !(e.leaveDate && e.leaveDate < today))
    .map(e => ({ emp: e, b: _calcBalance_(e, rows, holidays, master, today) }))
    .filter(x => x.b && x.b.basis !== "FIRST" && x.b.remaining >= min);
}

function _sendPromo_(stage, by) {
  const sent = [];
  const log = _promoLogSheet_();
  _promoTargets_().forEach(({ emp, b }) => {
    const body =
      `<div style="font-family:'Malgun Gothic',sans-serif;max-width:520px;border:1px solid #eee;border-radius:12px;padding:24px;color:#333;line-height:1.6">` +
      `<h2 style="margin:0 0 12px;color:#1a73e8">🌴 남은 연차 사용 안내</h2>` +
      `<p>${Utils.escapeHtml(emp.name)}님, 현재 연차 사용 현황을 알려드립니다.</p>` +
      `<table style="border-collapse:collapse;font-size:15px;background:#f8f9fa;border-radius:8px;width:100%">` +
      `<tr><td style="padding:8px 12px;color:#777">연차 기간</td><td style="padding:8px 12px"><b>${b.periodStart} ~ ${b.periodEnd}</b></td></tr>` +
      `<tr><td style="padding:8px 12px;color:#777">발생</td><td style="padding:8px 12px">${b.granted}일</td></tr>` +
      `<tr><td style="padding:8px 12px;color:#777">사용</td><td style="padding:8px 12px">${b.used}일</td></tr>` +
      `<tr><td style="padding:8px 12px;color:#777">남은 연차</td><td style="padding:8px 12px;color:#d93025"><b>${b.remaining}일</b></td></tr></table>` +
      `<p>남은 연차는 <b>${b.periodEnd}</b>에 소멸됩니다. 사용 계획을 세워 앱에서 신청해 주세요.</p>` +
      `<p style="text-align:center"><a href="${CONFIG.WEB_APP_URL}" style="display:inline-block;background:#1a73e8;color:#fff;padding:12px 24px;border-radius:8px;text-decoration:none;font-weight:bold">휴가 신청하기</a></p>` +
      `<p style="font-size:12px;color:#999">근로기준법 제61조(연차 유급휴가의 사용 촉진)에 따른 안내입니다. (${stage})</p></div>`;
    try {
      MailApp.sendEmail(emp.email, `[연차 사용 안내] 남은 연차 ${b.remaining}일 (${b.periodEnd} 소멸)`, "", { htmlBody: body });
      log.appendRow([new Date(), stage, emp.name, emp.email, b.periodStart + " ~ " + b.periodEnd, b.granted, b.used, b.remaining, by]);
      sent.push(emp.name);
    } catch (e) {
      Logger.log(`❌ 연차 안내 메일 실패 (${emp.email}): ${e.message}`);
    }
  });
  return sent;
}

function _promoLogSheet_() {
  let sh = getSpreadsheet_().getSheetByName(PROMO_LOG_SHEET);
  if (!sh) {
    sh = getSpreadsheet_().insertSheet(PROMO_LOG_SHEET);
    sh.appendRow(["발송일시", "차수", "이름", "이메일", "연차 기간", "발생", "사용", "잔여", "발송자"]);
    sh.getRange(1, 1, 1, 9).setFontWeight("bold");
  }
  return sh;
}

// ========== 연차 현황 보고서 ==========

/** 관리자: 연차 현황 CSV 를 내 메일로 받기 (엑셀에서 바로 열림) */
function adminEmailReport(token) {
  const ctx = _requireAdmin_(token);
  const csv = _leaveReportCsv_(_adminView_(ctx));
  const name = `연차현황_${_fmt_(new Date())}.csv`;
  MailApp.sendEmail(ctx.email, `[연차 현황] ${_fmt_(new Date())} 기준`, "직원별 연차 현황을 첨부합니다. 엑셀에서 열어 보세요.",
    { attachments: [Utilities.newBlob("\uFEFF" + csv, "text/csv", name)] });
  return { ok: true, to: ctx.email };
}

function _leaveReportCsv_(view) {
  const head = ["이름", "이메일", "본사근무", "입사일", "퇴사일", "근속", "기준", "기간 시작", "기간 끝", "기본 발생", "조정", "총 발생", "사용", "잔여",
    view.switchDate ? view.switchDate + " 발생 예정" : "다음 기간 발생 예정"];
  const q = v => { const s = String(v == null ? "" : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const lines = [head.map(q).join(",")];
  view.employees.forEach(e => {
    const b = e.balance || {};
    lines.push([e.name, e.email, e.hq === false ? "N" : "Y", e.joinDate, e.leaveDate, b.tenure, b.basisLabel, b.periodStart, b.periodEnd,
      b.base, b.adjust, b.granted, b.used, b.remaining, e.next ? e.next.granted : ""].map(q).join(","));
  });
  return lines.join("\r\n");
}
