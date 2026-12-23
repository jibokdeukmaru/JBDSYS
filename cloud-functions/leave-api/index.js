// HTTP-triggered Cloud Function: 휴가신청(부서장→대표 2단계 결재) 전체를 구글시트 대신
// Firestore(leaves 컬렉션)로 처리한다. reserve-script(Code.gs)의 applyLeave/getLeaves/
// getLeavesPublic/approveLeave/cancelLeave/requestChangeLeave/requestCancelLeave 로직을
// 그대로 이식한 것 — 서버측 결재 권한 검증(결재라인 포함 여부/직급/현재 단계 일치)도
// 원본과 동일하게 유지한다. Admin SDK를 쓰므로 firestore.rules와 무관하게 항상 접근 가능
// (leaves 컬렉션은 규칙상 클라이언트 write가 전부 막혀있고, 이 함수만 실제로 씀).
const admin = require('firebase-admin');
admin.initializeApp();
const db = admin.firestore();

function nowStr() {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(new Date());
  const get = t => parts.find(p => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}
function todayStr() { return nowStr().slice(0, 10); }

async function getEmployee(id) {
  const snap = await db.collection('employees').doc(String(id)).get();
  return snap.exists ? snap.data() : null;
}


// ★ (2026-09-30 보안) 예전엔 이 함수 키(_appKey)만 맞으면 요청에 적힌 아이디/권한을 그대로 믿었다.
//   그 키는 ERP 웹페이지 소스에 공개돼 있어 외부인이 남의 비밀번호 초기화·관리자 승격·휴가 승인 등을
//   할 수 있었다. 이제 ERP 로그인 때 발급된 Firebase 로그인 토큰(_idToken)으로 "요청한 직원"을 확인하고,
//   아이디·권한은 요청값이 아니라 Firestore employees/{uid}의 최신값을 쓴다.
async function getCaller(params, req) {
  const authHeader = String((req.get && req.get('Authorization')) || '');
  const idToken = String(params._idToken || '').trim() || (authHeader.indexOf('Bearer ') === 0 ? authHeader.slice(7) : '');
  if (!idToken) return null;
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    const snap = await admin.firestore().collection('employees').doc(String(decoded.uid)).get();
    if (!snap.exists) return null; // 익명 로그인 등 직원이 아닌 토큰
    const emp = snap.data() || {};
    if (emp.leaveDate && String(emp.leaveDate) <= new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10)) return null; // 퇴사자
    return Object.assign({}, emp, { id: String(decoded.uid) });
  } catch (e) {
    return null;
  }
}
const NEED_LOGIN = { status: 'error', message: '로그인 정보를 확인할 수 없습니다. 로그아웃 후 다시 로그인해 주세요.' };
const NO_PERMISSION = { status: 'error', message: '권한이 없습니다.' };

async function createNotification(n) {
  try {
    await db.collection('notifications').add({
      toEmail: n.toEmail, type: n.type || '', title: n.title || '', body: n.body || '',
      relatedId: n.relatedId || '', createdAtMs: Date.now(),
      read: false, sent: false, pushSent: false
    });
  } catch (e) { console.error('createNotification 실패:', e.message); }
}

// ★ 2026-11-25 ERP 화면(window._fmtLeavePeriod)과 같은 로직 — 떨어진 날짜를 구간별로 표시.
function fmtLeavePeriod(r) {
  // 실제 고른 날짜(selectedDates)를 연속 구간으로 묶어 "12/15~16 (2일), 12/29~31 (3일)"로 표시.
  // selectedDates가 없으면(예전 신청) startDate~endDate 연속으로 본다. 반차 등은 구간 일수에 1일당 일수를 곱한다.
  let ds = r && r.selectedDates;
  if (typeof ds === 'string') { try { ds = JSON.parse(ds); } catch (e) { ds = []; } }
  ds = Array.isArray(ds) ? ds.filter(Boolean).map(String).sort() : [];
  if (!ds.length && r && r.startDate) {
    const s = new Date(r.startDate + 'T00:00:00Z'), e = new Date((r.endDate || r.startDate) + 'T00:00:00Z');
    for (let d = new Date(s); d <= e && ds.length < 400; d.setUTCDate(d.getUTCDate() + 1)) ds.push(d.toISOString().slice(0, 10));
  }
  ds = ds.filter((v, i) => ds.indexOf(v) === i);
  if (!ds.length) return '';
  const total = parseFloat(r.days);
  const per = Number.isFinite(total) && total > 0 ? total / ds.length : 1;
  const nextDay = k => { const d = new Date(k + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
  const runs = [];
  ds.forEach(k => { const last = runs[runs.length - 1]; if (last && nextDay(last[last.length - 1]) === k) last.push(k); else runs.push([k]); });
  const thisYear = String(new Date().getFullYear());
  const md = k => (k.slice(0, 4) !== thisYear ? k.slice(0, 4) + '/' : '') + Number(k.slice(5, 7)) + '/' + Number(k.slice(8, 10));
  const nd = n => String(Math.round(n * 100) / 100);
  return runs.map(run => {
    const a = run[0], b = run[run.length - 1];
    const label = run.length === 1 ? md(a) : (a.slice(0, 7) === b.slice(0, 7) ? md(a) + '~' + Number(b.slice(8, 10)) : md(a) + '~' + md(b));
    return label + ' (' + nd(run.length * per) + '일)';
  }).join(', ');
}

async function notifyLeaveApprover(status, approverIds, name, leaveType, days, period) {
  const needRole = status === '대기' ? 'manager' : status === '대표승인대기' ? 'head' : null;
  if (!needRole) return;
  for (const aid of (approverIds || [])) {
    const emp = await getEmployee(aid);
    if (!emp || !emp.email) continue;
    const isRight = needRole === 'manager' ? emp.isManager : emp.isHead;
    if (!isRight) continue;
    await createNotification({
      toEmail: emp.email, type: 'leaveApproval', title: '휴가 결재 대기',
      body: `${name}님의 ${leaveType} 총 ${days}일${period ? ' (' + period + ')' : ''} 신청이 결재를 기다리고 있습니다.`
    });
  }
}

// 관리자가 과거 이력(앱 도입 전 사용분 등)을 결재 절차 없이 바로 확정 상태로 등록.
// 관리자페이지 "결재완료 내역" 카드의 수동 등록 폼에서만 호출된다.
async function adminCreateLeave(p) {
  const id = String(p.id || '');
  const days = parseFloat(p.days) || 0;
  const now = nowStr();
  const startDate = String(p.startDate || '');
  const docRef = await db.collection('leaves').add({
    empId: id, name: p.name || '', dept: p.dept || '',
    appliedAt: now, startDate, endDate: String(p.endDate || startDate),
    days, leaveType: p.leaveType || '연차', reason: p.reason || '(관리자 수동 등록)',
    status: '확정', managerApproval: '관리자 수동등록', headApproval: `관리자 수동등록(${now})`,
    approverIds: [], requestType: '', prevSnapshot: null, selectedDates: [],
    deducted: false, createdAtMs: Date.now()
  });
  return { status: 'ok', applyId: docRef.id };
}

async function submitLeave(p) {
  const id = String(p.id || '');
  const isHead = p.isHead === 'true' || p.isHead === true;
  const isManager = p.isManager === 'true' || p.isManager === true;
  const isManagerApplicant = !isHead && isManager;
  const status = isHead ? '확정' : (isManagerApplicant ? '대표승인대기' : '대기');
  const now = nowStr();
  const managerApproval = isHead ? '자동승인' : (isManagerApplicant ? '해당없음(부서장 본인 신청)' : '');
  const headApproval = isHead ? `자동승인(${now})` : '';
  const days = parseFloat(p.days) || 0;
  const approverIds = String(p.approverIds || '').split(',').map(s => s.trim()).filter(Boolean);
  let selectedDates = [];
  try { selectedDates = JSON.parse(p.selectedDates || '[]'); } catch (e) {}

  const docRef = await db.collection('leaves').add({
    empId: id, name: p.name || '', dept: p.dept || '',
    appliedAt: now, startDate: String(p.startDate || ''), endDate: String(p.endDate || ''),
    days, leaveType: p.leaveType || '연차', reason: p.reason || '',
    status, managerApproval, headApproval, approverIds, requestType: '',
    prevSnapshot: null, selectedDates, deducted: false, createdAtMs: Date.now()
  });
  if (!isHead) await notifyLeaveApprover(status, approverIds, p.name || '', p.leaveType || '연차', days,
    fmtLeavePeriod({ startDate: p.startDate, endDate: p.endDate, selectedDates, days }));
  return { status: 'ok', applyId: docRef.id };
}

// ★ (2026-10-23 읽기 절감) 결재대기 확인이 팀장·대표 PC마다 60초 간격으로 호출되는데, 매번 leaves 전체를
//   읽고 나서 본인 건만 걸러냈다(Firestore 읽기 대부분). 이제 직원 조회는 "본인 신청 + 본인이 결재자인 건"만
//   쿼리로 가져온다 — 아래 마지막 filter는 예전과 똑같이 그대로 적용하므로 돌려주는 결과는 동일하다.
//   · empId: 숫자/문자 어느 쪽으로 저장됐어도 찾도록 둘 다 조회
//   · approverIds: 배열(array-contains) + 예전 문자열 형식("12,34")은 문자열 타입만 범위조회로 가져옴
async function _getLeaveDocsFor(myId) {
  const col = db.collection('leaves');
  const ids = [myId];
  if (/^\d+$/.test(myId) && String(Number(myId)) === myId) ids.push(Number(myId));
  const snaps = await Promise.all([
    col.where('empId', 'in', ids).get(),
    col.where('approverIds', 'array-contains', myId).get(),
    col.where('approverIds', '>=', '').where('approverIds', '<', '').get()
  ]);
  const byId = new Map();
  snaps.forEach(s => s.docs.forEach(d => byId.set(d.id, d)));
  // 전체 조회(.get())와 같은 순서(문서ID 오름차순)로 맞춘다
  return Array.from(byId.values()).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

async function getLeaves(p) {
  const scoped = !!(p && p.id && p.role !== 'admin');
  const docs = scoped ? await _getLeaveDocsFor(String(p.id)) : (await db.collection('leaves').get()).docs;
  let rows = docs.map(d => Object.assign({ rowIdx: d.id }, d.data()));
  if (scoped) {
    const myId = String(p.id);
    rows = rows.filter(r => String(r.empId || '') === myId || (r.approverIds || []).includes(myId));
  }
  rows = rows.map(r => Object.assign({}, r, { id: r.empId }));
  return { status: 'ok', rows };
}

async function getLeavesPublic() {
  const snap = await db.collection('leaves').where('status', '==', '확정').get();
  const rows = snap.docs.map(d => d.data())
    .filter(r => r.startDate)
    .map(r => ({
      id: r.empId, name: r.name, dept: r.dept,
      startDate: r.startDate, endDate: r.endDate,
      days: r.days, leaveType: r.leaveType, status: r.status,
      selectedDates: r.selectedDates || []
    }));
  return { status: 'ok', rows };
}

// ★ (2026-12-23) 변경 요청이 반려/철회되면 직접 고른 날짜(12/15, 12/29처럼 떨어진 날짜)도 요청 전으로 되돌린다.
//   예전 기록엔 이 값이 없다 — 취소 요청은 날짜를 안 바꾸므로 그대로 두고, 변경 요청은 비워서 시작~종료일로 표시되게 한다.
function prevDates(data, snapshot) {
  if (Array.isArray(snapshot.selectedDates)) return snapshot.selectedDates;
  return data.requestType === '취소' ? (data.selectedDates || []) : [];
}

async function approveLeave(p) {
  const rowIdx = String(p.rowIdx || '');
  const action = p.approveAction;
  const approverRole = p.approverRole;
  const approverId = String(p.approverId || '');
  const now = nowStr();
  const ref = db.collection('leaves').doc(rowIdx);
  const snap = await ref.get();
  if (!snap.exists) return { status: 'error', message: '존재하지 않는 신청건입니다.' };
  const data = snap.data();
  const curStatus = String(data.status || '').trim();
  const approverIds = data.approverIds || [];

  if (!approverId || !approverIds.includes(approverId)) {
    return { status: 'error', message: '이 신청건의 결재권자가 아닙니다.' };
  }
  const emp = await getEmployee(approverId);
  if (!emp) return { status: 'error', message: '결재자 정보를 확인할 수 없습니다.' };
  if (approverRole === 'manager') {
    if (!emp.isManager) return { status: 'error', message: '부서장 결재 권한이 없습니다.' };
    if (curStatus !== '대기') return { status: 'error', message: '지금은 부서장 결재 단계가 아닙니다(이미 처리됐을 수 있음).' };
  } else if (approverRole === 'head') {
    if (!emp.isHead) return { status: 'error', message: '대표 결재 권한이 없습니다.' };
    if (curStatus !== '대표승인대기') return { status: 'error', message: '지금은 대표 결재 단계가 아닙니다(이미 처리됐을 수 있음).' };
  } else {
    return { status: 'error', message: '잘못된 결재 요청입니다.' };
  }

  const requestType = data.requestType || '';

  if (action === 'reject' && requestType) {
    const snapshot = data.prevSnapshot || null;
    if (snapshot) {
      await ref.update({
        startDate: snapshot.startDate || '', endDate: snapshot.endDate || '',
        days: snapshot.days || 0, leaveType: snapshot.leaveType || '연차',
        reason: snapshot.reason || '', status: snapshot.status || '확정',
        managerApproval: snapshot.managerApproval || '', headApproval: snapshot.headApproval || '',
        requestType: '', prevSnapshot: null, selectedDates: prevDates(data, snapshot)
      });
      return { status: 'ok' };
    }
  }

  if (approverRole === 'manager') {
    if (action === 'approve') {
      await ref.update({ managerApproval: `승인(${now})`, status: '대표승인대기' });
      await notifyLeaveApprover('대표승인대기', approverIds, data.name || '', data.leaveType || '연차', data.days, fmtLeavePeriod(data));
    } else {
      await ref.update({ managerApproval: `반려(${now})`, status: '반려' });
    }
  } else if (approverRole === 'head') {
    if (action === 'approve') {
      await ref.update({
        headApproval: `승인(${now})`,
        status: requestType === '취소' ? '취소' : '확정',
        prevSnapshot: null, requestType: ''
      });
    } else {
      await ref.update({ headApproval: `반려(${now})`, status: '반려' });
    }
  }
  return { status: 'ok' };
}

async function cancelLeave(p) {
  const rowIdx = String(p.rowIdx || '');
  const requesterId = String(p.id || '');
  const ref = db.collection('leaves').doc(rowIdx);
  const snap = await ref.get();
  if (!snap.exists) return { status: 'error', message: '존재하지 않는 신청건입니다.' };
  const data = snap.data();
  if (String(data.empId || '').trim() !== requesterId) return { status: 'error', message: '본인만 취소 가능합니다.' };
  // ★ 2026-11-25: 최종 확정 전(대기·대표승인대기)인 새 신청건은 결재 없이 바로 취소.
  //   변경/취소 요청이 진행 중인 건은 여기서 취소하면 원래 확정 휴가까지 날아가므로 막고 '요청 철회'로 보낸다.
  const st = String(data.status || '').trim();
  if (data.requestType) return { status: 'error', message: '변경/취소 요청 중인 건입니다. 요청 철회를 이용하세요.' };
  if (st !== '대기' && st !== '대표승인대기') return { status: 'error', message: '결재 전(대기) 상태만 바로 취소 가능합니다.' };
  await ref.update({ status: '취소' });
  return { status: 'ok' };
}

// ★ 2026-11-25: 진행 중인 변경/취소 요청을 본인이 철회 — 요청 전 상태(prevSnapshot)로 되돌린다.
async function withdrawLeaveRequest(p) {
  const rowIdx = String(p.rowIdx || '');
  const requesterId = String(p.id || '');
  const ref = db.collection('leaves').doc(rowIdx);
  const snap = await ref.get();
  if (!snap.exists) return { status: 'error', message: '존재하지 않는 신청건입니다.' };
  const data = snap.data();
  if (String(data.empId || '').trim() !== requesterId) return { status: 'error', message: '본인만 철회 가능합니다.' };
  const st = String(data.status || '').trim();
  const snapshot = data.prevSnapshot || null;
  if (!data.requestType || !snapshot || (st !== '대기' && st !== '대표승인대기')) {
    return { status: 'error', message: '철회할 요청이 없습니다(이미 처리됐을 수 있음).' };
  }
  await ref.update({
    startDate: snapshot.startDate || '', endDate: snapshot.endDate || '',
    days: snapshot.days || 0, leaveType: snapshot.leaveType || '연차',
    reason: snapshot.reason || '', status: snapshot.status || '확정',
    managerApproval: snapshot.managerApproval || '', headApproval: snapshot.headApproval || '',
    requestType: '', prevSnapshot: null, selectedDates: prevDates(data, snapshot)
  });
  return { status: 'ok' };
}

async function requestChangeLeave(p) {
  const rowIdx = String(p.rowIdx || '');
  const requesterId = String(p.id || '');
  const ref = db.collection('leaves').doc(rowIdx);
  const snap = await ref.get();
  if (!snap.exists) return { status: 'error', message: '존재하지 않는 신청건입니다.' };
  const data = snap.data();
  if (String(data.empId || '').trim() !== requesterId) return { status: 'error', message: '본인만 변경 가능합니다.' };
  const curStatus = String(data.status || '').trim();
  if (['반려', '취소'].includes(curStatus)) return { status: 'error', message: '변경할 수 없는 상태입니다.' };
  const curStartDate = data.startDate || '';
  if (curStartDate && curStartDate < todayStr()) return { status: 'error', message: '이미 지난 휴가는 변경할 수 없습니다.' };
  if (data.requestType) return { status: 'error', message: '이미 변경/취소 요청 중인 건입니다. 요청 철회 후 다시 시도하세요.' };

  const days = parseFloat(p.days) || 0;
  let selectedDates = [];
  try { selectedDates = JSON.parse(p.selectedDates || '[]'); } catch (e) {}

  if (curStatus === '대기') {
    await ref.update({
      startDate: String(p.startDate || ''), endDate: String(p.endDate || ''),
      days, leaveType: p.leaveType || '연차', reason: p.reason || '', selectedDates
    });
  } else {
    const snapshot = {
      status: curStatus, startDate: curStartDate, endDate: data.endDate || '',
      days: data.days, leaveType: data.leaveType, reason: data.reason,
      managerApproval: data.managerApproval, headApproval: data.headApproval,
      selectedDates: data.selectedDates || []
    };
    await ref.update({
      startDate: String(p.startDate || ''), endDate: String(p.endDate || ''),
      days, leaveType: p.leaveType || '연차', reason: '[변경요청] ' + (p.reason || ''),
      status: '대기', managerApproval: '', headApproval: '',
      requestType: '변경', prevSnapshot: snapshot, selectedDates
    });
    await notifyLeaveApprover('대기', data.approverIds || [], data.name || '', p.leaveType || '연차', days,
      fmtLeavePeriod({ startDate: p.startDate, endDate: p.endDate, selectedDates, days }));
  }
  return { status: 'ok' };
}

async function requestCancelLeave(p) {
  const rowIdx = String(p.rowIdx || '');
  const requesterId = String(p.id || '');
  const ref = db.collection('leaves').doc(rowIdx);
  const snap = await ref.get();
  if (!snap.exists) return { status: 'error', message: '존재하지 않는 신청건입니다.' };
  const data = snap.data();
  if (String(data.empId || '').trim() !== requesterId) return { status: 'error', message: '본인만 취소 가능합니다.' };
  const curStatus = String(data.status || '').trim();
  const curStartDate = data.startDate || '';
  if (curStartDate && curStartDate < todayStr()) return { status: 'error', message: '이미 지난 휴가는 취소할 수 없습니다.' };
  if (data.requestType) return { status: 'error', message: '이미 변경/취소 요청 중인 건입니다. 요청 철회 후 다시 시도하세요.' };

  if (curStatus === '대기') {
    await ref.update({ status: '취소' });
  } else if (curStatus === '대표승인대기' || curStatus === '확정') {
    const snapshot = {
      status: curStatus, startDate: curStartDate, endDate: data.endDate || '',
      days: data.days, leaveType: data.leaveType, reason: data.reason,
      managerApproval: data.managerApproval, headApproval: data.headApproval,
      selectedDates: data.selectedDates || []
    };
    await ref.update({
      reason: '[취소요청] ' + (data.reason || ''), status: '대기',
      managerApproval: '', headApproval: '', requestType: '취소', prevSnapshot: snapshot
    });
    await notifyLeaveApprover('대기', data.approverIds || [], data.name || '', data.leaveType || '연차', data.days, fmtLeavePeriod(data));
  } else {
    return { status: 'error', message: '취소할 수 없는 상태입니다.' };
  }
  return { status: 'ok' };
}

exports.leaveApi = async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).send('');

  let bodyObj = req.body;
  if (Buffer.isBuffer(bodyObj)) bodyObj = bodyObj.toString('utf8');
  if (typeof bodyObj === 'string') {
    try { bodyObj = JSON.parse(bodyObj); } catch (e) { bodyObj = {}; }
  }
  if (!bodyObj || typeof bodyObj !== 'object' || Object.keys(bodyObj).length === 0) {
    const raw = req.rawBody ? req.rawBody.toString('utf8') : '';
    if (raw) { try { bodyObj = JSON.parse(raw); } catch (e) { bodyObj = {}; } }
  }
  const params = Object.assign({}, req.query, bodyObj || {});

  if (String(params._appKey || '').trim() !== String(process.env.INTERNAL_API_KEY || '').trim()) {
    return res.status(403).json({ status: 'error', message: '인증 실패' });
  }

  const action = params.action;
  // 모든 기능은 로그인한 직원만. 아이디·권한은 요청값 대신 확인된 직원 정보로 덮어쓴다.
  const caller = await getCaller(params, req);
  if (!caller) return res.status(401).json(NEED_LOGIN);
  const canManageLeave = caller.role === 'admin' || !!caller.leaveManagerEditor;
  if (action === 'applyLeave') {
    params.id = caller.id;
    params.name = caller.name || params.name;
    params.dept = caller.dept || params.dept || '';
    params.isHead = caller.isHead ? 'true' : 'false';
    params.isManager = caller.isManager ? 'true' : 'false';
  } else if (action === 'adminCreateLeave') {
    if (!canManageLeave) return res.status(403).json(NO_PERMISSION);
  } else if (action === 'getLeaves') {
    // 전체 조회(role=admin)는 관리자·연차관리 권한자만, 그 외엔 본인/본인이 결재자인 건만
    if (params.role === 'admin' && canManageLeave) { delete params.id; }
    else { params.id = caller.id; params.role = caller.role === 'admin' ? 'admin' : 'staff'; }
  } else if (action === 'approveLeave') {
    params.approverId = caller.id;
  } else if (['cancelLeave', 'requestChangeLeave', 'requestCancelLeave', 'withdrawLeaveRequest'].indexOf(action) !== -1) {
    params.id = caller.id;
  }
  try {
    let result;
    switch (action) {
      case 'applyLeave': result = await submitLeave(params); break;
      case 'adminCreateLeave': result = await adminCreateLeave(params); break;
      case 'getLeaves': result = await getLeaves(params); break;
      case 'getLeavesPublic': result = await getLeavesPublic(); break;
      case 'approveLeave': result = await approveLeave(params); break;
      case 'cancelLeave': result = await cancelLeave(params); break;
      case 'requestChangeLeave': result = await requestChangeLeave(params); break;
      case 'requestCancelLeave': result = await requestCancelLeave(params); break;
      case 'withdrawLeaveRequest': result = await withdrawLeaveRequest(params); break;
      default: result = { status: 'error', message: '알 수 없는 action: ' + action };
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ status: 'error', message: err.message });
  }
};
