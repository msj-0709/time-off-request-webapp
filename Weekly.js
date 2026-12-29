/**
 * ============================================
 * Weekly.gs - 주간업무보고
 * ============================================
 *
 * - 로그인한 직원이 휴대폰에서 주간업무보고를 작성하고, 메일로 발송 (본문 표 + 같은 양식 docx 첨부)
 * - 제목: 주간업무보고_YYYYMMDD(해당 주 금요일)_이름
 * - 받는 사람: 관리 탭에서 지정 (스크립트 속성 WEEKLY_REPORT_TO, 없으면 __Settings WEEKLY_REPORT_TO)
 * - 참조: 작성자가 + 로 추가 (다음 주에 다시 불러옴), 작성자 본인은 자동 참조
 * - 보내는 사람:
 *     스크립트 속성 GMAIL_SA_KEY(서비스 계정 JSON, 도메인 전체 위임 gmail.send)가 있으면 작성자 본인 Gmail 로 발송
 *     없으면 앱 배포자 계정으로 발송 (보낸 사람 이름 = 작성자, 회신 = 작성자)
 * - 기록: '주간업무보고' 시트 (임시저장/발송)
 * - 양식: WeeklyTemplate.html (docx 를 base64 로 저장, {{AUTHOR}} 등 자리표시자)
 */

const WEEKLY_SHEET = "주간업무보고";
const WEEKLY_HEADERS = ["금요일", "이메일", "이름", "상태", "금주_업무", "금주_기타", "차주_업무", "차주_기타", "참조", "저장일시", "발송일시", "발송방식"];
const WEEKLY_TO_KEY = "WEEKLY_REPORT_TO";
const GMAIL_SA_KEY = "GMAIL_SA_KEY";

// ========== API ==========

/** 주간보고 화면 데이터. friday 생략 시 이번 주 (토·일은 지난 금요일) */
function weeklyGet(token, friday) {
  const ctx = _ctx_(token);
  const fri = _validFriday_(friday) || _currentFriday_();
  const rows = new SheetManager(_getResponseSheet()).data;
  const me = _weeklyAuthor_(ctx.email, rows);
  const all = _weeklyRows_();
  const mine = all.filter(r => r.email === ctx.email);
  const cur = mine.find(r => r.friday === fri) || null;
  const prev = mine.find(r => r.friday === _addDays_(fri, -7)) || null;
  const lastCc = mine.filter(r => r.cc).sort((a, b) => b.friday.localeCompare(a.friday))[0];

  return {
    friday: fri,
    today: _fmt_(new Date()),
    thisRange: [_addDays_(fri, -4), fri],
    nextRange: [_addDays_(fri, 3), _addDays_(fri, 7)],
    author: me,
    subject: _weeklySubject_(fri, me),
    to: _weeklyTo_().map(e => ({ email: e, name: _emailNameMap_(rows)[e] || "" })),
    cc: cur && cur.cc ? _splitEmails_(cur.cc) : (lastCc ? _splitEmails_(lastCc.cc) : []),
    report: cur,
    prevPlan: prev ? { work: prev.nextWork, etc: prev.nextEtc } : null,
    leaves: _weeklyLeaves_(ctx.email, rows, fri),
    sender: _hasServiceAccount_() ? "self" : "app",
    history: mine.filter(r => r.status === "SENT").sort((a, b) => b.friday.localeCompare(a.friday)).slice(0, 8)
      .map(r => ({ friday: r.friday, sentAt: r.sentAt }))
  };
}

/** 임시 저장 */
function weeklySave(token, data) {
  const ctx = _ctx_(token);
  const rows = new SheetManager(_getResponseSheet()).data;
  const r = _weeklyNormalize_(data);
  _weeklyUpsert_(ctx.email, _weeklyAuthor_(ctx.email, rows), r, "DRAFT", "");
  return weeklyGet(token, r.friday);
}

/** 발송 */
function weeklySend(token, data) {
  const ctx = _ctx_(token);
  const rows = new SheetManager(_getResponseSheet()).data;
  const author = _weeklyAuthor_(ctx.email, rows);
  const r = _weeklyNormalize_(data);
  if (!r.thisWork && !r.nextWork) throw new Error("업무 사항을 입력해 주세요.");
  const to = _weeklyTo_();
  if (!to.length) throw new Error("받는 사람이 설정되지 않았습니다. 관리자에게 문의해 주세요.");
  const cc = r.cc.filter(e => to.indexOf(e) < 0 && e !== ctx.email);
  cc.push(ctx.email);   // 본인은 항상 참조 (보낸 기록 보관용)

  const subject = _weeklySubject_(r.friday, author);
  const html = _weeklyHtml_(author, r);
  const docx = _weeklyDocx_(author, r, subject + ".docx");
  const method = _sendMailAs_(ctx.email, author, to, cc, subject, html, docx);

  _weeklyUpsert_(ctx.email, author, r, "SENT", method);
  writeToLog(`Weekly report sent: ${author} ${r.friday} (${method})`);
  const out = weeklyGet(token, r.friday);
  out.sentMethod = method;
  return out;
}

/** 관리자: 받는 사람 설정 + 이번 주 제출 현황 */
function adminWeeklyGet(token) {
  const ctx = _requireAdmin_(token);
  return _adminWeeklyView_(ctx);
}

function adminWeeklySetTo(token, emails) {
  const ctx = _requireAdmin_(token);
  const list = _splitEmails_(emails);
  if (!list.length) throw new Error("받는 사람 이메일을 입력해 주세요.");
  list.forEach(e => { if (!EMAIL_REGEX.test(e)) throw new Error(`이메일 형식이 올바르지 않습니다: ${e}`); });
  PropertiesService.getScriptProperties().setProperty(WEEKLY_TO_KEY, list.join(","));
  writeToLog(`Weekly report recipients set by ${ctx.email}`);
  return _adminWeeklyView_(ctx);
}

function _adminWeeklyView_(ctx) {
  const fri = _currentFriday_();
  const rows = new SheetManager(_getResponseSheet()).data;
  const master = _leaveMaster_(rows);
  const today = _fmt_(new Date());
  const sent = {};
  _weeklyRows_().forEach(r => { if (r.friday === fri && r.status === "SENT") sent[r.email] = r.sentAt; });
  return {
    friday: fri,
    to: _weeklyTo_().join(", "),
    sender: _hasServiceAccount_() ? "self" : "app",
    status: master.employees
      .filter(e => e.email && e.hq !== false && !(e.leaveDate && e.leaveDate < today))
      .map(e => ({ name: e.name, email: e.email, sentAt: sent[e.email] || "" }))
  };
}

// ========== 날짜·작성자 ==========

/** 이번 주 금요일 (월~금 → 이번 주, 토·일 → 지난 금요일) */
function _currentFriday_() {
  const today = _fmt_(new Date());
  const w = new Date(today + "T00:00:00Z").getUTCDay();   // 0=일
  const diff = w === 6 ? -1 : w === 0 ? -2 : 5 - w;
  return _addDays_(today, diff);
}

function _validFriday_(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return "";
  return new Date(s + "T00:00:00Z").getUTCDay() === 5 ? s : "";
}

function _weeklyAuthor_(email, rows) {
  return _emailNameMap_(rows)[email] || email.split("@")[0];
}

function _weeklySubject_(fri, author) {
  return `주간업무보고_${fri.replace(/-/g, "")}_${author}`;
}

function _weeklyTo_() {
  const p = PropertiesService.getScriptProperties().getProperty(WEEKLY_TO_KEY);
  return _splitEmails_(p || SETTINGS.WEEKLY_REPORT_TO || "");
}

function _splitEmails_(s) {
  const out = [];
  String(Array.isArray(s) ? s.join(",") : s || "").toLowerCase().split(/[\s,;]+/).forEach(e => {
    e = e.trim();
    if (e && e.indexOf("@") > 0 && out.indexOf(e) < 0) out.push(e);
  });
  return out;
}

/** 이번 주·다음 주의 내 휴가 (기타 사항 자동 채우기용) */
function _weeklyLeaves_(email, rows, fri) {
  const holidays = _getHolidays_();
  const ranges = { thisWeek: [_addDays_(fri, -4), fri], nextWeek: [_addDays_(fri, 3), _addDays_(fri, 7)] };
  const out = { thisWeek: [], nextWeek: [] };
  rows.map(r => _toDto_(r, holidays))
    .filter(d => d.email === email && (d.state === STATES.APPROVED || d.state === STATES.PENDING))
    .sort((a, b) => a.start.localeCompare(b.start))
    .forEach(d => {
      Object.keys(ranges).forEach(k => {
        const [s, e] = ranges[k];
        if (d.start > e || d.end < s) return;
        const md = x => `${Number(x.slice(5, 7))}/${Number(x.slice(8, 10))}`;
        const span = d.start === d.end ? md(d.start) : `${md(d.start)}~${md(d.end)}`;
        let label = d.type === "연차" ? (d.sub && d.sub.indexOf("반차") >= 0 ? d.sub : "연차휴가") : d.type;
        if (k === "nextWeek") label += " 예정";
        out[k].push(`${label} (${span})`);
      });
    });
  return out;
}

// ========== 시트 ==========

function _weeklySheet_() {
  let sh = getSpreadsheet_().getSheetByName(WEEKLY_SHEET);
  if (!sh) {
    sh = getSpreadsheet_().insertSheet(WEEKLY_SHEET);
    sh.getRange(1, 1, 1, WEEKLY_HEADERS.length).setValues([WEEKLY_HEADERS]).setFontWeight("bold");
    sh.getRange("A:A").setNumberFormat("@");
  }
  return sh;
}

function _weeklyRows_() {
  const sh = getSpreadsheet_().getSheetByName(WEEKLY_SHEET);
  if (!sh) return [];
  const tz = CONFIG.TIMEZONE;
  const f = v => v instanceof Date ? Utilities.formatDate(v, tz, "yyyy-MM-dd HH:mm") : String(v || "");
  return sh.getDataRange().getValues().slice(1).map((r, i) => ({
    __row: i + 2,
    friday: r[0] instanceof Date ? _fmt_(r[0]) : String(r[0] || "").trim(),
    email: String(r[1] || "").trim().toLowerCase(),
    name: String(r[2] || ""),
    status: String(r[3] || ""),
    thisWork: String(r[4] || ""), thisEtc: String(r[5] || ""),
    nextWork: String(r[6] || ""), nextEtc: String(r[7] || ""),
    cc: String(r[8] || ""),
    savedAt: f(r[9]), sentAt: f(r[10]), method: String(r[11] || "")
  })).filter(r => r.friday && r.email);
}

function _weeklyNormalize_(d) {
  d = d || {};
  const fri = _validFriday_(d.friday);
  if (!fri) throw new Error("보고 주간이 올바르지 않습니다.");
  const t = v => String(v || "").replace(/\r/g, "").replace(/\s+$/, "").slice(0, 5000);
  return { friday: fri, thisWork: t(d.thisWork), thisEtc: t(d.thisEtc), nextWork: t(d.nextWork), nextEtc: t(d.nextEtc), cc: _splitEmails_(d.cc || []) };
}

function _weeklyUpsert_(email, name, r, status, method) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = _weeklySheet_();
    const cur = _weeklyRows_().find(x => x.email === email && x.friday === r.friday);
    if (cur && cur.status === "SENT" && status === "DRAFT") throw new Error("이미 발송한 보고서입니다. 고친 뒤 '다시 보내기'를 눌러 주세요.");
    const now = new Date();
    const row = [r.friday, email, name, status, r.thisWork, r.thisEtc, r.nextWork, r.nextEtc, r.cc.join(", "), now,
      status === "SENT" ? now : (cur ? cur.sentAt : ""), status === "SENT" ? method : (cur ? cur.method : "")];
    if (cur) sh.getRange(cur.__row, 1, 1, row.length).setValues([row]);
    else sh.appendRow(row);
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
}

// ========== 본문·첨부 ==========

/** 줄 → 항목 [{level:0|1|-1(plain), text}] : '-'·'·'·공백으로 시작하면 세부 항목, '※'는 일반 문장 */
function _weeklyItems_(text) {
  return String(text || "").split("\n").map(line => {
    if (!line.trim()) return null;
    if (/^\s*※/.test(line)) return { level: -1, text: line.trim() };
    const m = line.match(/^(\s+|\s*[-·•ㆍ*]\s*)(.*)$/);
    if (m && m[2].trim()) return { level: 1, text: m[2].trim() };
    return { level: 0, text: line.trim() };
  }).filter(Boolean);
}

function _weeklyHtml_(author, r) {
  const esc = s => Utils.escapeHtml(s);
  const md = x => `${x.slice(0, 4)}.${x.slice(5, 7)}.${x.slice(8, 10)}`;
  const cell = text => {
    const items = _weeklyItems_(text);
    if (!items.length) return "&nbsp;";
    return items.map(it => it.level === 1
      ? `<div style="padding-left:18px">◦ ${esc(it.text)}</div>`
      : it.level === -1 ? `<div style="padding-left:18px;color:#555">${esc(it.text)}</div>`
      : `<div style="margin-top:4px"><b>• ${esc(it.text)}</b></div>`).join("");
  };
  const th = "border:1px solid #999;background:#f1f3f4;padding:6px 8px;font-size:13px";
  const td = "border:1px solid #999;padding:8px;font-size:13px;vertical-align:top;line-height:1.6";
  const fri = r.friday;
  return `<div style="font-family:'Malgun Gothic',sans-serif;color:#222;max-width:900px">` +
    `<h2 style="text-align:center;text-decoration:underline double;margin:0 0 6px">주간 업무 보고 (작성자 : ${esc(author)})</h2>` +
    `<div style="text-align:right;font-size:13px;margin-bottom:6px">작성일자 : ${md(fri)}</div>` +
    `<table style="border-collapse:collapse;width:100%">` +
    `<tr><th style="${th};width:80px">구분</th><th style="${th}">금주 실적 (${md(_addDays_(fri, -4))}~${md(fri).slice(5)})</th>` +
    `<th style="${th}">차주 계획 (${md(_addDays_(fri, 3))}~${md(_addDays_(fri, 7)).slice(5)})</th></tr>` +
    `<tr><th style="${th}">업무 사항</th><td style="${td}">${cell(r.thisWork)}</td><td style="${td}">${cell(r.nextWork)}</td></tr>` +
    `<tr><th style="${th}">기타 사항<br><span style="font-weight:normal;font-size:11px">(교육, 휴가 등<br>업무 외 사항)</span></th>` +
    `<td style="${td}">${cell(r.thisEtc)}</td><td style="${td}">${cell(r.nextEtc)}</td></tr></table>` +
    `<p style="font-size:12px;color:#888">같은 내용의 Word 파일을 첨부했습니다.</p></div>`;
}

const WEEKLY_RPR = '<w:rPr><w:rFonts w:hint="eastAsia"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>';
// 칸마다 번호가 1부터 시작하도록 양식에 있는 서로 다른 번호 목록(numId)을 사용
const WEEKLY_NUM = { TW_WORK: 7, NW_WORK: 5, TW_ETC: 4, NW_ETC: 6 };
const WEEKLY_PPR = {
  num: id => `<w:pPr><w:pStyle w:val="a6"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr><w:rPr><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>`,
  sub: '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:rPr><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>',
  plain: '<w:pPr><w:rPr><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:pPr>'
};

function _weeklyCellXml_(text, key) {
  const x = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const items = _weeklyItems_(text);
  if (!items.length) return `<w:p>${WEEKLY_PPR.plain}</w:p>`;
  return items.map(it => {
    const ppr = it.level === 1 ? WEEKLY_PPR.sub : it.level === -1 ? WEEKLY_PPR.plain : WEEKLY_PPR.num(WEEKLY_NUM[key]);
    return `<w:p>${ppr}<w:r>${WEEKLY_RPR}<w:t xml:space="preserve">${x(it.text)}</w:t></w:r></w:p>`;
  }).join("");
}

/** 양식 docx 의 자리표시자를 채워 새 docx Blob 생성 */
function _weeklyDocx_(author, r, fileName) {
  const b64 = HtmlService.createHtmlOutputFromFile("WeeklyTemplate").getContent().replace(/\s+/g, "");
  const zip = Utilities.newBlob(Utilities.base64Decode(b64), "application/zip", "t.zip");
  const md = x => `${x.slice(0, 4)}.${x.slice(5, 7)}.${x.slice(8, 10)}`;
  const fri = r.friday;
  const x = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const files = Utilities.unzip(zip).map(f => {
    if (f.getName() !== "word/document.xml") return f;
    const xml = f.getDataAsString("UTF-8")
      .replace("{{AUTHOR}}", x(author))
      .replace("{{DATE}}", md(fri))
      .replace("{{THIS}}", `${md(_addDays_(fri, -4))}~${md(fri).slice(5)}`)
      .replace("{{NEXT}}", `${md(_addDays_(fri, 3))}~${md(_addDays_(fri, 7)).slice(5)}`)
      .replace("{{TW_WORK}}", _weeklyCellXml_(r.thisWork, "TW_WORK"))
      .replace("{{NW_WORK}}", _weeklyCellXml_(r.nextWork, "NW_WORK"))
      .replace("{{TW_ETC}}", _weeklyCellXml_(r.thisEtc, "TW_ETC"))
      .replace("{{NW_ETC}}", _weeklyCellXml_(r.nextEtc, "NW_ETC"));
    return Utilities.newBlob(xml, "application/xml", "word/document.xml");
  });
  return Utilities.zip(files, fileName)
    .setContentType("application/vnd.openxmlformats-officedocument.wordprocessingml.document");
}

// ========== 발송 ==========

function _hasServiceAccount_() {
  return !!PropertiesService.getScriptProperties().getProperty(GMAIL_SA_KEY);
}

/** 작성자 본인 Gmail 로 발송 (서비스 계정 설정 시), 아니면 앱 계정으로 발송. 반환: "self" | "app" */
function _sendMailAs_(fromEmail, fromName, to, cc, subject, html, attachment) {
  if (_hasServiceAccount_()) {
    const token = _gmailToken_(fromEmail);
    const raw = Utilities.base64EncodeWebSafe(_mime_(fromEmail, fromName, to, cc, subject, html, attachment));
    const res = UrlFetchApp.fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "post", contentType: "application/json", muteHttpExceptions: true,
      headers: { Authorization: "Bearer " + token },
      payload: JSON.stringify({ raw })
    });
    if (res.getResponseCode() >= 300) throw new Error("Gmail 발송 실패: " + res.getContentText().slice(0, 300));
    return "self";
  }
  MailApp.sendEmail({ to: to.join(","), cc: cc.join(","), subject, htmlBody: html, name: fromName, replyTo: fromEmail, attachments: [attachment] });
  return "app";
}

/** 서비스 계정(도메인 전체 위임)으로 fromEmail 의 gmail.send 토큰 발급 (50분 캐시) */
function _gmailToken_(fromEmail) {
  const cache = CacheService.getScriptCache();
  const ck = "gm_tok_" + fromEmail;
  const hit = cache.get(ck);
  if (hit) return hit;
  const sa = JSON.parse(PropertiesService.getScriptProperties().getProperty(GMAIL_SA_KEY));
  const now = Math.floor(Date.now() / 1000);
  const enc = o => Utilities.base64EncodeWebSafe(JSON.stringify(o)).replace(/=+$/, "");
  const input = enc({ alg: "RS256", typ: "JWT" }) + "." + enc({
    iss: sa.client_email, sub: fromEmail, scope: "https://www.googleapis.com/auth/gmail.send",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600
  });
  const sig = Utilities.base64EncodeWebSafe(Utilities.computeRsaSha256Signature(input, sa.private_key)).replace(/=+$/, "");
  const res = UrlFetchApp.fetch("https://oauth2.googleapis.com/token", {
    method: "post", muteHttpExceptions: true,
    payload: { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: input + "." + sig }
  });
  const body = JSON.parse(res.getContentText() || "{}");
  if (!body.access_token) throw new Error("Gmail 권한 확인 실패 (관리자 설정을 확인해 주세요): " + (body.error_description || body.error || res.getResponseCode()));
  cache.put(ck, body.access_token, 3000);
  return body.access_token;
}

/** MIME 메시지 (HTML 본문 + 첨부 1개) → bytes */
function _mime_(fromEmail, fromName, to, cc, subject, html, attachment) {
  const b = "=_weekly_" + Utilities.getUuid().replace(/-/g, "");
  const hdr = s => "=?UTF-8?B?" + Utilities.base64Encode(s, Utilities.Charset.UTF_8) + "?=";
  const wrap = s => s.replace(/(.{76})/g, "$1\r\n");
  const lines = [
    `From: ${hdr(fromName)} <${fromEmail}>`,
    `To: ${to.join(", ")}`,
    cc.length ? `Cc: ${cc.join(", ")}` : null,
    `Subject: ${hdr(subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${b}"`,
    "",
    `--${b}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap(Utilities.base64Encode(html, Utilities.Charset.UTF_8)),
    `--${b}`,
    `Content-Type: ${attachment.getContentType()}; name="${hdr(attachment.getName())}"`,
    `Content-Disposition: attachment; filename="${hdr(attachment.getName())}"`,
    "Content-Transfer-Encoding: base64",
    "",
    wrap(Utilities.base64Encode(attachment.getBytes())),
    `--${b}--`,
    ""
  ].filter(l => l !== null);
  return Utilities.newBlob(lines.join("\r\n")).getBytes();
}
