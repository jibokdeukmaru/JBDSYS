// HTTP-triggered Cloud Function: ERP "자료실" 탭 — 공유 드라이브의 'ERP 자료실' 폴더(하위 폴더 포함)에 있는
// 파일 목록을 보여주고, 로그인한 직원만 내려받게 하는 읽기 전용 프록시. (2026-12-22)
// drive-gallery와 같은 구조·같은 서비스계정(GMAIL_SA_EMAIL/GMAIL_SA_KEY)·같은 인증(INTERNAL_API_KEY + Firebase 로그인 토큰)을 쓴다.
// 파일 추가/삭제는 구글드라이브에서 폴더에 직접 넣고 빼는 것으로 한다 — 이 함수는 쓰기 권한(drive.readonly)이 없다.
import functions from '@google-cloud/functions-framework';
import { google } from 'googleapis';
import admin from 'firebase-admin';
if (!admin.apps.length) admin.initializeApp();

const SA_EMAIL = process.env.GMAIL_SA_EMAIL;
const SA_KEY = (process.env.GMAIL_SA_KEY || '').replace(/\\n/g, '\n');
const INTERNAL_KEY = process.env.INTERNAL_API_KEY;
const ROOT_FOLDER_ID = process.env.LIBRARY_ROOT_FOLDER_ID;

let _drive = null;
function driveClient() {
  if (_drive) return _drive;
  const jwt = new google.auth.JWT({ email: SA_EMAIL, key: SA_KEY, scopes: ['https://www.googleapis.com/auth/drive.readonly'] });
  _drive = google.drive({ version: 'v3', auth: jwt });
  return _drive;
}

// 로그인한 (퇴사하지 않은) 직원인지 — drive-gallery와 동일
const _callerCache = new Map();
async function isEmployee(req) {
  const authHeader = String((req.get && req.get('Authorization')) || '');
  const idToken = String((req.query && req.query._idToken) || (req.body && req.body._idToken) || '').trim()
    || (authHeader.indexOf('Bearer ') === 0 ? authHeader.slice(7) : '');
  if (!idToken) return false;
  const hit = _callerCache.get(idToken);
  if (hit && hit > Date.now()) return true;
  try {
    const decoded = await admin.auth().verifyIdToken(idToken);
    const snap = await admin.firestore().collection('employees').doc(String(decoded.uid)).get();
    if (!snap.exists) return false;
    const emp = snap.data() || {};
    if (emp.leaveDate && String(emp.leaveDate) <= new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10)) return false;
    if (_callerCache.size > 500) _callerCache.clear();
    _callerCache.set(idToken, Math.min(decoded.exp * 1000, Date.now() + 10 * 60 * 1000));
    return true;
  } catch (e) {
    return false;
  }
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';

// 요청한 id가 자료실 루트(또는 그 하위)인지 부모를 따라 올라가며 확인 — 다른 드라이브 폴더 열람 방지
const verifiedWithinRoot = new Set([ROOT_FOLDER_ID]);
async function isWithinRoot(drive, id) {
  if (verifiedWithinRoot.has(id)) return true;
  const chain = [id];
  let current = id;
  for (let i = 0; i < 20; i++) {
    let meta;
    try { meta = await drive.files.get({ fileId: current, fields: 'id,parents', supportsAllDrives: true }); }
    catch (e) { return false; }
    const parents = meta.data.parents || [];
    if (parents.includes(ROOT_FOLDER_ID) || (parents[0] && verifiedWithinRoot.has(parents[0]))) {
      chain.forEach(c => verifiedWithinRoot.add(c));
      return true;
    }
    if (!parents.length) return false;
    current = parents[0];
    chain.push(current);
  }
  return false;
}

const CACHE_MS = 60 * 1000;
const _cache = new Map();
let _rootName = null;

async function listFolder(drive, folderId) {
  const out = [];
  let pageToken;
  do {
    const r = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id,name,mimeType,size,modifiedTime,description)',
      pageSize: 1000, pageToken, orderBy: 'folder,name_natural',
      supportsAllDrives: true, includeItemsFromAllDrives: true, corpora: 'allDrives',
    });
    out.push(...(r.data.files || []));
    pageToken = r.data.nextPageToken;
  } while (pageToken);
  const folders = out.filter(f => f.mimeType === FOLDER_MIME).map(f => ({ id: f.id, name: f.name, description: f.description || '' }));
  // 구글 문서/시트(내보내기가 필요한 형식)는 원본 파일이 아니라서 제외 — 자료실엔 실제 파일만
  const files = out.filter(f => f.mimeType !== FOLDER_MIME && !/^application\/vnd\.google-apps\./.test(f.mimeType || ''))
    .map(f => ({ id: f.id, name: f.name, mimeType: f.mimeType || '', size: Number(f.size || 0), modifiedTime: f.modifiedTime || '', description: f.description || '' }));
  folders.forEach(f => verifiedWithinRoot.add(f.id));
  return { folders, files };
}

functions.http('driveLibrary', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  res.set('Access-Control-Expose-Headers', 'Content-Disposition, X-File-Size');
  if (req.method === 'OPTIONS') return res.status(204).send('');

  const key = (req.query && req.query._appKey) || (req.body && req.body._appKey);
  if (!INTERNAL_KEY || key !== INTERNAL_KEY) return res.status(403).json({ status: 'error', message: '인증 실패' });
  if (!(await isEmployee(req))) {
    return res.status(401).json({ status: 'error', message: '로그인 정보를 확인할 수 없습니다. 로그아웃 후 다시 로그인해 주세요.' });
  }
  if (!ROOT_FOLDER_ID) return res.status(500).json({ status: 'error', message: 'LIBRARY_ROOT_FOLDER_ID 환경변수 누락' });

  const action = req.query.action;
  const drive = driveClient();
  try {
    if (action === 'list') {
      const folderId = String(req.query.folderId || ROOT_FOLDER_ID);
      if (!(await isWithinRoot(drive, folderId))) return res.status(403).json({ status: 'error', message: '허용되지 않은 폴더입니다' });
      let c = _cache.get(folderId);
      if (!c || req.query.fresh === '1' || Date.now() - c.at > CACHE_MS) {
        c = { at: Date.now(), data: await listFolder(drive, folderId) };
        if (_cache.size > 200) _cache.clear();
        _cache.set(folderId, c);
      }
      if (!_rootName) {
        const m = await drive.files.get({ fileId: ROOT_FOLDER_ID, fields: 'name', supportsAllDrives: true });
        _rootName = m.data.name;
      }
      return res.json({ status: 'ok', rootId: ROOT_FOLDER_ID, rootName: _rootName, folderId, ...c.data });
    }

    if (action === 'download') {
      const fileId = String(req.query.fileId || '');
      if (!fileId) return res.status(400).json({ status: 'error', message: 'fileId 누락' });
      if (!(await isWithinRoot(drive, fileId))) return res.status(403).json({ status: 'error', message: '허용되지 않은 파일입니다' });
      const meta = await drive.files.get({ fileId, fields: 'name,mimeType,size', supportsAllDrives: true });
      if (/^application\/vnd\.google-apps\./.test(meta.data.mimeType || '')) return res.status(400).json({ status: 'error', message: '구글 문서 형식은 받을 수 없습니다' });
      const stream = await drive.files.get({ fileId, alt: 'media', supportsAllDrives: true }, { responseType: 'stream' });
      const name = meta.data.name || 'download';
      res.setHeader('Content-Type', meta.data.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name));
      // Content-Length를 주면 Cloud Run 응답 크기 제한(32MB)에 걸릴 수 있어 청크 전송으로 보낸다 — 진행률용 크기는 별도 헤더로
      res.setHeader('X-File-Size', String(meta.data.size || ''));
      res.setHeader('Cache-Control', 'private, no-store');
      stream.data.on('error', e => { console.error('다운로드 스트림 오류:', e); try { res.end(); } catch (_) {} });
      stream.data.pipe(res);
      return;
    }

    return res.status(400).json({ status: 'error', message: '알 수 없는 action' });
  } catch (e) {
    console.error('자료실 오류:', e);
    if (!res.headersSent) res.status(500).json({ status: 'error', message: e.message });
  }
});
