// HTTP-triggered Cloud Function (called daily by Cloud Scheduler): renews Gmail watch()
// registrations for every active employee — Gmail watch expires after max 7 days.
const { google } = require('googleapis');
const crypto = require('crypto');
const admin = require('firebase-admin');

const PROJECT_ID = 'jibokdeukmaru-erp-504904';
const TOPIC = `projects/${PROJECT_ID}/topics/gmail-push`;
if (!admin.apps.length) admin.initializeApp({ projectId: PROJECT_ID });
const firestore = admin.firestore();

const SA_EMAIL = process.env.GMAIL_SA_EMAIL;
const SA_KEY = (process.env.GMAIL_SA_KEY || '').replace(/\\n/g, '\n');
const SERVER_KEY = String(process.env.SERVER_API_KEY || '').trim(); // 웹페이지에 없는 서버 전용 키(2026-12-23)
function safeEqual(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}

exports.renewWatches = async (req, res) => {
  if (!SERVER_KEY || !safeEqual(String(req.get('X-Server-Key') || '').trim(), SERVER_KEY)) {
    return res.status(403).send('인증 실패');
  }
  try {
    // ★ (2026-10-02) 직원 목록을 구글시트(RESERVE스크립트) 대신 Firestore employees에서 직접 읽는다 —
    //   공용 메일함 지정(mailbox)은 Firestore에만 있다. 지정된 직원은 개인 메일함 대신 그 공용 메일함을
    //   감시 대상으로 넣고(여러 명이 같은 메일함이면 한 번만), 지정 없으면 기존처럼 본인 사내 이메일.
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const empSnap = await firestore.collection('employees').get();
    const boxes = new Set();
    const resigned = [];
    empSnap.forEach((d) => {
      const e = d.data() || {};
      if (e.leaveDate && String(e.leaveDate) <= today) { resigned.push(d.id); return; }
      const box = String(e.mailbox || e.email || '').trim().toLowerCase();
      if (box) boxes.add(box);
    });
    const employees = Array.from(boxes).map((email) => ({ email }));

    // ★ (2026-12-23 보안) 퇴사일이 지난 직원의 로그인을 매일 확인해 막는다 — 이미 로그인된 기기까지 풀림.
    //   (퇴사 처리 버튼은 auth-api가 바로 막고, 여기는 예전 퇴사자·미래 날짜 퇴사 예약을 챙긴다)
    let blocked = 0;
    for (const uid of resigned) {
      try {
        const u = await admin.auth().getUser(uid);
        if (u.disabled) continue;
        await admin.auth().updateUser(uid, { disabled: true });
        await admin.auth().revokeRefreshTokens(uid);
        blocked++;
      } catch (e) {
        if (e.code !== 'auth/user-not-found') console.error(`퇴사자 로그인 차단 실패(${uid}):`, e.message);
      }
    }

    let ok = 0;
    for (const emp of employees) {
      try {
        const jwt = new google.auth.JWT({
          email: SA_EMAIL,
          key: SA_KEY,
          scopes: ['https://www.googleapis.com/auth/gmail.modify'],
          subject: emp.email,
        });
        const gmail = google.gmail({ version: 'v1', auth: jwt });
        const result = await gmail.users.watch({
          userId: 'me',
          requestBody: { topicName: TOPIC, labelIds: ['INBOX'] },
        });
        await firestore.collection('gmailWatchState').doc(emp.email).set({
          historyId: String(result.data.historyId),
          expiration: String(result.data.expiration),
          updatedAtMs: Date.now(),
        }, { merge: true });
        ok++;
      } catch (e) {
        console.error(`watch 갱신 실패(${emp.email}):`, e.message);
      }
    }
    res.json({ status: 'ok', renewed: ok, total: employees.length, blocked });
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message });
  }
};
