/**
 * ============================================
 * Main.gs - 메인 진입점
 * ============================================
 *
 * 외부에서 호출되는 함수들 (트리거, 웹앱 등)
 */

/**
 * 웹앱 진입점 (GET 요청)
 *
 * - 파라미터 없음: 휴가 관리 앱(Index.html) 표시
 * - ?form=1      : 기존 구글 폼으로 리다이렉트 (fallback)
 * - ?i=&state=   : 메일 링크를 통한 승인/반려 처리
 */
function doGet(e) {
  const params = (e && e.parameter) || {};

  if (params.form) {
    return createRedirectPage(CONFIG.GOOGLE_FORM_URL);
  }

  if (!params.i) {
    const tpl = HtmlService.createTemplateFromFile("Index");
    // 주소에 로그인 토큰(?t=)이 있으면 화면 데이터를 페이지에 미리 담아 보냄 → 추가 서버 왕복 없이 바로 표시
    tpl.bootJson = "null";
    if (params.t) {
      try {
        tpl.bootJson = JSON.stringify(getBootstrap(String(params.t)))
          .replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
      } catch (err) {
        tpl.bootJson = "null";   // 토큰 만료 등 → 클라이언트가 평소처럼 처리
      }
    }
    const out = tpl.evaluate();
    // 아이콘 지정이 실패해도 앱은 열리도록 분리
    try { out.setFaviconUrl(CONFIG.APP_ICON_URL); } catch (e) { console.warn("favicon: " + e); }
    return out
      .setTitle("휴가 신청")
      .addMetaTag("viewport", "width=device-width, initial-scale=1, viewport-fit=cover")
      .addMetaTag("mobile-web-app-capable", "yes")
      .addMetaTag("apple-mobile-web-app-capable", "yes")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }

  // 승인/반려 처리
  const { i: uuid, state } = params;
  // 구글 로그인 없이 열리는 웹앱이므로, 메일을 받은 승인자(행의 승인자 컬럼)를 처리자로 기록
  const user = null;

  try {
    const lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      const sheet = _getResponseSheet();
      const manager = new SheetManager(sheet);

      if (state === STATES.APPROVED) {
        manager.approve(uuid, user);
        return createApprovalPage('✅', '승인이 완료되었습니다', '#1e8e3e');

      } else if (state === STATES.DENIED) {
        manager.deny(uuid, user);
        return createApprovalPage('❌', '반려 처리가 완료되었습니다', '#d93025');

      } else {
        throw new Error("잘못된 요청 상태입니다.");
      }
    } finally {
      lock.releaseLock();
    }

  } catch (err) {
    Logger.log(`❌ 에러: ${err.message}`);
    return createErrorPage(err.message);
  }
}

/**
 * 폼 제출 트리거
 */
function onFormSubmit(e) {
  Logger.log("=== 폼 제출 처리 시작 ===");

  try {
    // 트리거 환경에서 getActiveSpreadsheet()는 null을 반환할 수 있으므로 openById() 사용
    const ss = getSpreadsheet_();
    const sheet = ss.getSheetByName(CONFIG.SHEETS.RESPONSES);

    if (!sheet) {
      throw new Error(`'${CONFIG.SHEETS.RESPONSES}' 시트를 찾을 수 없습니다.`);
    }

    // Form이 중간에 삽입한 경우 맨 끝으로 이동
    if (e && e.range) {
      const insertedRow = e.range.getRow();
      const currentLast = sheet.getLastRow();
      if (insertedRow < currentLast) {
        Logger.log(`⚠️ 잘못된 위치(${insertedRow}행) 감지 → 맨 끝으로 이동`);
        const numCols = sheet.getLastColumn();
        const rowData = sheet.getRange(insertedRow, 1, 1, numCols).getValues()[0];
        sheet.deleteRow(insertedRow);
        sheet.appendRow(rowData);
      }
    }

    const lastRow = sheet.getLastRow();
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];

    // 이메일 자동 입력
    const emailCol = headers.findIndex(h => h.toString().includes('이메일')) + 1;
    let email = null;

    if (e && e.response) {
      email = e.response.getRespondentEmail();
    } else if (e && e.namedValues && e.namedValues['이메일 주소']) {
      email = e.namedValues['이메일 주소'][0];
    } else {
      email = Session.getActiveUser().getEmail();
    }

    if (emailCol && email && !sheet.getRange(lastRow, emailCol).getValue()) {
      sheet.getRange(lastRow, emailCol).setValue(email);
      Logger.log(`이메일 자동 입력: ${email}`);
    }

    new SheetManager(sheet).processNewEntries();

    writeToLog("Form Submitted");
    Logger.log("=== 폼 제출 처리 완료 ===");

  } catch (err) {
    Logger.log(`❌ 폼 제출 에러: ${err.message}`);
    Logger.log(err.stack);
  }
}

/**
 * Google Workspace Add-on 홈페이지
 */
function onHomepage(e) {
  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle("HR System"))
    .addSection(
      CardService.newCardSection()
        .addWidget(
          CardService.newTextParagraph()
            .setText("인사관리 시스템에 오신 것을 환영합니다.")
        )
    )
    .build();
}

/**
 * PENDING 상태이지만 메일이 발송되지 않은 행에 승인 요청 메일 재발송
 * Apps Script 편집기에서 직접 실행하세요.
 */
function resendPendingEmails() {
  const sheet = _getResponseSheet();
  const manager = new SheetManager(sheet);

  const targets = manager.data.filter(row => row.state === STATES.PENDING && row.identifier);

  if (targets.length === 0) {
    Logger.log("재발송 대상 없음 (PENDING + identifier 있는 행 없음)");
    return;
  }

  targets.forEach(row => {
    // URL 생성 (SheetManager static 메서드로 단일화)
    const urls = SheetManager._buildApprovalUrls(row.identifier);
    row.approvalurl = urls.approvalurl;
    row.denyurl = urls.denyurl;

    try {
      EmailService.sendPendingEmail(row);
      Logger.log(`✅ ${row.__row}행 재발송 완료`);
    } catch (err) {
      Logger.log(`❌ ${row.__row}행 재발송 실패: ${err.message}`);
    }
  });
}

// ========== 디버그 함수 (편집기에서 직접 실행) ==========

/**
 * 시트의 실제 컬럼명(키) 확인
 * __Settings 템플릿 작성 시 사용할 변수명을 확인합니다.
 * Apps Script 편집기에서 직접 실행하세요.
 */
function debugRowKeys() {
  const sheet = _getResponseSheet();
  const manager = new SheetManager(sheet);

  if (manager.data.length === 0) {
    Logger.log("데이터가 없습니다.");
    return;
  }

  const lastRow = manager.data[manager.data.length - 1];
  Logger.log("=== 사용 가능한 템플릿 변수 목록 ===");
  Object.keys(lastRow)
    .filter(k => k !== "__row")
    .forEach(k => Logger.log(`{{${k}}} = "${lastRow[k]}"`));
}

// ========== Private 함수 ==========

/**
 * 응답 시트 가져오기
 */
function _getResponseSheet() {
  const sheet = getSheet_(CONFIG.SHEETS.RESPONSES);

  if (!sheet) {
    throw new Error(`'${CONFIG.SHEETS.RESPONSES}' 시트를 찾을 수 없습니다.`);
  }

  return sheet;
}
