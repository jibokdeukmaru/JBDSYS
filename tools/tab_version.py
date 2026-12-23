# tab-stock.html / tab-schedule.html 을 고친 뒤 실행: index.html의 버전값(?v=...)을 파일 내용에 맞춘다.
import hashlib, re, pathlib
root = pathlib.Path(__file__).resolve().parent.parent
p = root / 'index.html'
s = p.read_bytes().decode('utf8')
for f in ('tab-stock.html', 'tab-schedule.html'):
    v = hashlib.sha256((root / f).read_bytes().replace(b'\r\n', b'\n')).hexdigest()[:10]
    s, n = re.subn(re.escape(f) + r'\?v=[0-9a-f]+', f + '?v=' + v, s)
    assert n == 1, (f, n)
    print(f, v)
p.write_bytes(s.encode('utf8'))
