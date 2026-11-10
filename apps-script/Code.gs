/**
 * 결제알림 수집기 → 구글 시트 기록용 Apps Script 웹앱.
 *
 * 설정:
 *  1. 기록할 구글 시트에서 확장 프로그램 → Apps Script를 열고 이 코드를 붙여 넣는다.
 *  2. 프로젝트 설정(톱니바퀴) → 스크립트 속성에 TOKEN 을 추가하고, 폰 앱에 보이는 토큰을 값으로 넣는다.
 *  3. 배포 → 새 배포 → 유형: 웹 앱, 실행 사용자: 나, 액세스 권한: 모든 사용자 → 배포.
 *  4. 나온 웹앱 주소(…/exec)를 폰 앱에 넣는다.
 *  5. (멈춤 감시) 편집기 위쪽 함수 목록에서 setupMonitor 를 골라 ▶ 실행을 한 번 누른다.
 *     6시간마다 앱 신호를 확인해서, 하루 넘게 소식이 없거나 권한이 꺼져 있으면 내 Gmail로 알린다.
 *
 * 이 스크립트는 받은 행을 이 시트에 쓰기만 하고, 다른 곳으로 아무것도 보내지 않는다.
 * 경고 메일은 이 스크립트 주인(나)의 Gmail로만 보낸다.
 */

const SHEET_NAME = '결제내역';
const HEADERS = [
  '수신시각', '거래시각(알림)', '구분', '금액', '통화', '가맹점/내용',
  '카드/계좌', '할부', '누적/잔액', '앱', '패키지', '원문', 'ID',
];
// 앱 신호가 이 시간보다 오래 없으면 경고 메일 (앱은 6시간마다 신호를 보낸다)
const ALERT_AFTER_HOURS = 24;
// 권한은 켜져 있는데 이 시간 넘게 알림을 하나도 못 받았으면 경고
const NO_EVENT_HOURS = 48;
// 같은 결제가 여러 앱 알림으로 오면 한 줄만 남긴다 (예: 하나Pay 푸시 + 하나카드 문자).
// 같은 구분·금액·통화이고, 서로 다른 앱에서 이 시간 안에 오면 같은 결제로 본다.
// 같은 앱에서 온 같은 금액 두 건은 진짜 두 번 결제했을 수 있으니 합치지 않는다.
const SAME_PAYMENT_MINUTES = 10;
// 합칠 때 남길 알림: 카드사 앱 > 문자 > 그 밖의 앱(토스·페이 등)
const CARD_APPS = [
  'com.hanaskcard.paycla', 'com.shcard.smartpay', 'com.kbcard.cxh.appcard', 'kr.co.samsungcard.mpocket',
  'com.hyundaicard.appcard', 'com.lcacApp', 'com.wooricard.smartapp', 'nh.smart.nhallonepay', 'kvp.jjy.MispAndroid320',
];
const MESSAGE_APPS = ['com.samsung.android.messaging', 'com.google.android.apps.messaging', 'com.kakao.talk'];
// 걸러 낸 알림은 버리지 않고 이 탭에 남긴다. 진짜 결제가 빠졌는지 여기서 확인할 수 있다.
const FILTERED_SHEET = '걸러진 알림';
const RECENT_ROWS = 200;
// 같은 행이 두 번 들어오지 않도록 최근 이만큼의 ID와 비교한다
const DEDUP_WINDOW = 2000;

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'bad_json' });
  }

  const token = PropertiesService.getScriptProperties().getProperty('TOKEN');
  if (!token) return json_({ ok: false, error: 'TOKEN 스크립트 속성이 없음' });
  if (body.token !== token) return json_({ ok: false, error: '토큰이 다름' });

  if (body.heartbeat) {
    const hb = body.heartbeat;
    hb.receivedAt = Date.now();
    PropertiesService.getScriptProperties().setProperty('HEARTBEAT', JSON.stringify(hb));
    return json_({ ok: true, heartbeat: true });
  }

  if (body.test) return json_({ ok: true, test: true, sheet: SHEET_NAME });

  const rows = Array.isArray(body.rows) ? body.rows : [];
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sheet = getSheet_();
    const last = sheet.getLastRow();
    const n = Math.min(DEDUP_WINDOW, last - 1);
    const idCells = n > 0 ? sheet.getRange(last - n + 1, HEADERS.length, n, 1).getValues().map(r => r[0]) : [];

    // ID 칸에는 합쳐진 알림의 ID가 쉼표로 같이 들어갈 수 있다
    const existing = new Set();
    idCells.forEach(c => String(c).split(',').forEach(id => existing.add(id)));
    const recentStart = Math.max(2, last - RECENT_ROWS + 1);
    const recent = last >= 2 ? sheet.getRange(recentStart, 1, last - recentStart + 1, HEADERS.length).getValues() : [];

    const ids = [];
    const out = [];
    const changed = {}; // 시트에서 바꿔 쓸 행: 행 번호 → 값
    const filtered = [];
    rows.forEach(r => {
      if (!r || !r.id) return;
      ids.push(String(r.id));
      if (existing.has(String(r.id))) return;
      existing.add(String(r.id));
      const row = [
        r.receivedAt ? new Date(r.receivedAt) : new Date(),
        safe_(r.txTime),
        safe_(r.kind),
        typeof r.amount === 'number' ? r.amount : '',
        safe_(r.currency),
        safe_(r.merchant),
        safe_(r.card),
        safe_(r.installment),
        safe_(r.balance),
        safe_(r.app),
        safe_(r.pkg),
        safe_(r.raw),
        String(r.id),
      ];

      const match = findSamePayment_(row, recent, recentStart, out, changed);
      if (!match) {
        out.push(row);
        return;
      }
      const kept = match.values;
      const newIsBetter = priority_(row[COL.pkg]) > priority_(kept[COL.pkg]);
      const loser = newIsBetter ? kept : row;
      const winner = mergeRows_(newIsBetter ? row : kept, loser);
      winner[COL.receivedAt] = kept[COL.receivedAt];
      winner[COL.id] = String(kept[COL.id]) + ',' + String(r.id);
      if (match.where === 'out') out[match.index] = winner;
      else changed[match.index] = winner;
      recentReplace_(recent, recentStart, match, winner);
      filtered.push([new Date(), '같은 결제로 보고 한 줄로 합침', describe_(winner)].concat(loser));
    });

    Object.keys(changed).forEach(rowNum => {
      sheet.getRange(Number(rowNum), 1, 1, HEADERS.length).setValues([changed[rowNum]]);
    });
    if (out.length) {
      sheet.getRange(last + 1, 1, out.length, HEADERS.length).setValues(out);
    }
    if (filtered.length) {
      const fs = getFilteredSheet_();
      fs.getRange(fs.getLastRow() + 1, 1, filtered.length, filtered[0].length).setValues(filtered);
    }
    // 앱은 ids에 있는 행만 폰에서 지운다 (이미 있던 중복도 받은 것으로 친다)
    return json_({ ok: true, added: out.length, ids: ids });
  } finally {
    lock.releaseLock();
  }
}

/** 한 번만 실행: 6시간마다 checkHealth 가 돌도록 시간 트리거를 만든다. */
function setupMonitor() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'checkHealth')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkHealth').timeBased().everyHours(6).create();
  checkHealth();
}

/** 앱 신호를 보고 문제가 있으면 메일을 한 번 보낸다. 다시 정상이 되면 그것도 한 번 알린다. */
function checkHealth() {
  const props = PropertiesService.getScriptProperties();
  const hb = JSON.parse(props.getProperty('HEARTBEAT') || 'null');
  const problems = [];
  if (!hb) {
    problems.push('앱에서 아직 신호를 받은 적이 없습니다. 앱을 0.2.0 이상으로 설치했는지, 연결 테스트가 되는지 확인해 주세요.');
  } else {
    const hours = (Date.now() - hb.receivedAt) / 3600000;
    if (hours > ALERT_AFTER_HOURS) {
      problems.push('앱 신호가 ' + Math.floor(hours) + '시간째 없습니다. 폰이 꺼졌거나, 절전 때문에 앱이 멈췄거나, ' +
        '앱을 다시 깔고 토큰을 안 넣었을 수 있습니다. 앱을 한 번 열어 주세요.');
    } else {
      if (hb.listenerOn === false) problems.push('알림 접근 권한이 꺼져 있습니다. 앱을 열어 다시 켜 주세요.');
      if (hb.listenerOn && hb.lastEventAt && Date.now() - hb.lastEventAt > NO_EVENT_HOURS * 3600000) {
        problems.push('권한은 켜져 있는데 ' + NO_EVENT_HOURS + '시간 넘게 알림을 하나도 못 받았습니다. ' +
          '설정에서 알림 접근을 껐다가 다시 켜 주세요.');
      }
    }
  }

  const alerted = props.getProperty('ALERTED') === '1';
  const to = Session.getEffectiveUser().getEmail();
  const url = SpreadsheetApp.getActiveSpreadsheet().getUrl();
  if (problems.length && !alerted) {
    MailApp.sendEmail(to, '[결제알림 수집기] 수집이 멈춘 것 같아요',
      problems.map(p => '- ' + p).join('\n') + '\n\n시트: ' + url);
    props.setProperty('ALERTED', '1');
  } else if (!problems.length && alerted) {
    MailApp.sendEmail(to, '[결제알림 수집기] 다시 정상입니다', '앱 신호가 다시 들어오고 있습니다.\n\n시트: ' + url);
    props.deleteProperty('ALERTED');
  }
}

const COL = { receivedAt: 0, kind: 2, amount: 3, currency: 4, merchant: 5, card: 6, app: 9, pkg: 10, id: 12 };

function priority_(pkg) {
  if (CARD_APPS.indexOf(pkg) >= 0) return 3;
  if (MESSAGE_APPS.indexOf(pkg) >= 0) return 2;
  return 1;
}

const BRAND = /카드|뱅크|은행|페이|Pay/;

function isBlank_(v) {
  return String(v).replace(/[\s\u200b\u2068\u2069]/g, '') === '';
}

/** 남길 줄에 빠진 정보를 겹친 알림에서 채운다. 결제수단은 카드사 이름이 빠져 있으면 붙인다. */
function mergeRows_(winner, loser) {
  const merged = winner.slice();
  merged.forEach((v, i) => { if (isBlank_(v) && !isBlank_(loser[i])) merged[i] = loser[i]; });
  const card = String(merged[COL.card]);
  const other = String(loser[COL.card]);
  if (!BRAND.test(card) && BRAND.test(other)) {
    const brand = (other.match(/[가-힣A-Za-z]+(?:카드|뱅크|은행|페이|Pay)/) || [other])[0];
    merged[COL.card] = brand + ' ' + card;
  }
  return merged;
}

function isSamePayment_(a, b) {
  if (!a[COL.pkg] || !b[COL.pkg] || a[COL.pkg] === b[COL.pkg]) return false;
  if (a[COL.kind] !== b[COL.kind] || a[COL.currency] !== b[COL.currency]) return false;
  if (a[COL.amount] === '' || Number(a[COL.amount]) !== Number(b[COL.amount])) return false;
  const gap = Math.abs(new Date(a[COL.receivedAt]) - new Date(b[COL.receivedAt]));
  return gap <= SAME_PAYMENT_MINUTES * 60000;
}

/** 이번에 넣을 줄(out)과 시트의 최근 줄에서 같은 결제를 찾는다. 이미 합쳐진 줄은 다시 합치지 않는다. */
function findSamePayment_(row, recent, recentStart, out, changed) {
  for (let i = out.length - 1; i >= 0; i--) {
    if (String(out[i][COL.id]).indexOf(',') < 0 && isSamePayment_(row, out[i])) return { where: 'out', index: i, values: out[i] };
  }
  for (let i = recent.length - 1; i >= 0; i--) {
    const rowNum = recentStart + i;
    const values = changed[rowNum] || recent[i];
    if (String(values[COL.id]).indexOf(',') < 0 && isSamePayment_(row, values)) return { where: 'sheet', index: rowNum, values: values };
  }
  return null;
}

function recentReplace_(recent, recentStart, match, winner) {
  if (match.where === 'sheet') recent[match.index - recentStart] = winner;
}

function describe_(row) {
  const t = Utilities.formatDate(new Date(row[COL.receivedAt]), Session.getScriptTimeZone(), 'MM/dd HH:mm');
  return t + ' ' + row[COL.amount] + '원 ' + row[COL.merchant] + ' (' + row[COL.app] + ')';
}

function getFilteredSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(FILTERED_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(FILTERED_SHEET);
    sheet.appendRow(['걸러진 시각', '이유', '남긴 줄'].concat(HEADERS));
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function doGet() {
  return ContentService.createTextOutput('결제알림 수집기 웹앱이 동작 중입니다.');
}

function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
    sheet.getRange('A:A').setNumberFormat('yyyy-mm-dd hh:mm:ss');
    sheet.getRange('D:D').setNumberFormat('#,##0.##');
  }
  return sheet;
}

// 알림 글자가 =, +, -, @ 로 시작하면 시트가 수식으로 읽지 않도록 앞에 ' 를 붙인다
function safe_(v) {
  const s = v == null ? '' : String(v);
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
