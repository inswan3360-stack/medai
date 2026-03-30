// ── 서버 자체 검증 테스트 (API 키 없이 실행 가능) ──
const http = require('http');

const BASE = 'http://localhost:4000';

function req(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const options = {
      hostname: 'localhost', port: 4000,
      path, method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {})
      }
    };
    const r = http.request(options, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(d) }); }
        catch { resolve({ status: res.statusCode, body: d }); }
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function runTests() {
  let passed = 0, failed = 0;

  function test(name, fn) {
    return fn().then(() => { console.log(`  ✅ ${name}`); passed++; })
              .catch(e => { console.log(`  ❌ ${name}: ${e.message}`); failed++; });
  }

  console.log('\n🧪 MedAI 서버 테스트 시작\n');

  // 1. 헬스 체크
  await test('GET /health → 200 OK', async () => {
    const res = await req('GET', '/health');
    if (res.status !== 200) throw new Error(`상태 코드: ${res.status}`);
    if (res.body.status !== 'ok') throw new Error('status가 ok가 아님');
  });

  // 2. 잘못된 요청 차단
  await test('POST /api/diagnose 빈 바디 → 400', async () => {
    const res = await req('POST', '/api/diagnose', {});
    if (res.status !== 400) throw new Error(`기대: 400, 실제: ${res.status}`);
  });

  // 3. 메시지 배열 필수 검증
  await test('POST /api/diagnose messages 없음 → 400', async () => {
    const res = await req('POST', '/api/diagnose', { system: 'test' });
    if (res.status !== 400) throw new Error(`기대: 400, 실제: ${res.status}`);
  });

  // 4. 메시지 너무 많음
  await test('POST /api/diagnose 메시지 31개 → 400', async () => {
    const messages = Array.from({ length: 31 }, (_, i) => ({ role: 'user', content: `msg ${i}` }));
    const res = await req('POST', '/api/diagnose', { messages });
    if (res.status !== 400) throw new Error(`기대: 400, 실제: ${res.status}`);
  });

  // 5. maxTokens 초과
  await test('POST /api/diagnose maxTokens 5000 → 400', async () => {
    const messages = [{ role: 'user', content: '두통' }];
    const res = await req('POST', '/api/diagnose', { messages, maxTokens: 5000 });
    if (res.status !== 400) throw new Error(`기대: 400, 실제: ${res.status}`);
  });

  // 6. PubMed 프록시 (쿼리 없음)
  await test('GET /api/pubmed 쿼리 없음 → 400', async () => {
    const res = await req('GET', '/api/pubmed?');
    if (res.status !== 400) throw new Error(`기대: 400, 실제: ${res.status}`);
  });

  // 7. 정적 파일 서빙
  await test('GET / → index.html 반환', async () => {
    const res = await req('GET', '/');
    if (res.status !== 200) throw new Error(`기대: 200, 실제: ${res.status}`);
  });

  console.log(`\n결과: ${passed}개 통과 / ${failed}개 실패\n`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(err => {
  console.error('테스트 실행 오류:', err.message);
  console.error('서버가 실행 중인지 확인하세요: node server.js');
  process.exit(1);
});
