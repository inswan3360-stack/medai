// ══════════════════════════════════════════════════════
// MedAI 백엔드 서버
// 역할: API 키를 안전하게 보관하고, 클라이언트 요청을
//       Anthropic API로 중계 (프록시)
// ══════════════════════════════════════════════════════

require('dotenv').config();
const express    = require('express');
const cors       = require('cors');
const helmet     = require('helmet');
const rateLimit  = require('express-rate-limit');

const app = express();

// ── 1. 기본 보안 헤더 ──────────────────────────────
app.use(helmet());
app.use(express.json({ limit: '50kb' })); // 요청 크기 제한

// ── 정적 파일 서빙 (프론트엔드) ──────────────
const path = require('path');
app.use(express.static(path.join(__dirname, 'public')));

// ── 2. CORS 설정 ────────────────────────────────────
// 프로덕션에서는 실제 도메인으로 변경하세요
const ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  process.env.FRONTEND_URL, // 예: https://medai.your-domain.com
].filter(Boolean);

app.use(cors({
  origin: (origin, callback) => {
    // 개발 환경 (Postman 등) 허용
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    callback(new Error('CORS 정책 위반: 허용되지 않은 출처입니다.'));
  },
  methods: ['POST', 'GET'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// ── 3. Rate Limiting (사용량 제한) ──────────────────
// IP당 1분에 최대 10회 API 호출 허용
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,       // 1분
  max: 10,                   // 최대 10회
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.',
    retryAfter: 60,
  },
  handler: (req, res, next, options) => {
    console.warn(`[Rate Limit] IP: ${req.ip} 초과`);
    res.status(429).json(options.message);
  },
});

// 진단 API에만 rate limit 적용
const diagnosisLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000, // 24시간
  max: 3,                          // 무료: 하루 3회
  keyGenerator: (req, res) => {
    // 로그인 사용자는 user ID로, 미로그인은 IP로 구분
    // IPv4/IPv6 모두 안전하게 처리
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim()
               || req.socket?.remoteAddress
               || '0.0.0.0';
    return req.body?.userId || ip;
  },
  skip: (req) => {
    // 유료 플랜 사용자는 제한 없음
    return req.body.plan === 'paid';
  },
  message: {
    error: '오늘 무료 분석 횟수(3회)를 모두 사용했어요. 내일 다시 이용하시거나 유료 플랜으로 업그레이드하세요.',
    code: 'DAILY_LIMIT_EXCEEDED',
  },
});

// ── 4. API 키 확인 ───────────────────────────────────
if (!process.env.ANTHROPIC_API_KEY) {
  console.error('❌ ANTHROPIC_API_KEY가 .env 파일에 없습니다!');
  process.exit(1);
}

// ── 5. 헬스 체크 ────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ── 6. 메인 진단 API ────────────────────────────────
app.post('/api/diagnose', async (req, res, next) => {
  // 입력 검증을 rate limit보다 먼저 실행
  const { messages, system, maxTokens = 2500 } = req.body;
  if (!messages || !Array.isArray(messages))
    return res.status(400).json({ error: '올바른 형식의 메시지가 필요합니다.' });
  if (messages.length > 30)
    return res.status(400).json({ error: '대화가 너무 길어요.' });
  if (maxTokens > 3000)
    return res.status(400).json({ error: '토큰 한도 초과' });
  next();
}, apiLimiter, diagnosisLimiter, async (req, res) => {
  try {
    const { messages, system, maxTokens = 2500 } = req.body;

    // 이미지 포함 여부 확인 (multimodal)
    const hasImage = messages.some(m =>
      Array.isArray(m.content) && m.content.some(c => c.type === 'image')
    );

    // Anthropic API 호출
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        max_tokens: maxTokens,
        system: system || '당신은 따뜻한 건강 도우미입니다.',
        messages,
      }),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      console.error('[Anthropic Error]', response.status, errData);
      return res.status(502).json({
        error: 'AI 서비스 일시 오류입니다. 잠시 후 다시 시도해주세요.',
        code: 'UPSTREAM_ERROR',
      });
    }

    const data = await response.json();

    // 사용량 로깅 (나중에 DB에 저장)
    console.log(`[Usage] IP:${req.ip} | tokens:${data.usage?.input_tokens}in ${data.usage?.output_tokens}out | image:${hasImage}`);

    res.json({ content: data.content });

  } catch (err) {
    console.error('[Server Error]', err.message);
    res.status(500).json({ error: '서버 오류가 발생했습니다.', code: 'SERVER_ERROR' });
  }
});

// ── 7. PubMed 프록시 ────────────────────────────────
// PubMed는 원래 공개 API지만, 서버를 거치면
// API 키(있을 경우) 추가로 더 많은 요청 가능
app.get('/api/pubmed', apiLimiter, async (req, res) => {
  try {
    const { query, maxResults = 4 } = req.query;
    if (!query) return res.status(400).json({ error: '검색어가 필요합니다.' });

    const safeQuery = encodeURIComponent(query.slice(0, 200));
    const apiKey = process.env.PUBMED_API_KEY ? `&api_key=${process.env.PUBMED_API_KEY}` : '';

    // Search IDs
    const searchRes = await fetch(
      `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&term=${safeQuery}&retmax=${maxResults}&retmode=json&sort=relevance${apiKey}`
    );
    const searchData = await searchRes.json();
    const ids = searchData.esearchresult?.idlist || [];
    if (ids.length === 0) return res.json({ papers: [] });

    // Fetch summaries
    const summaryRes = await fetch(
      `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&id=${ids.join(',')}&retmode=json${apiKey}`
    );
    const summaryData = await summaryRes.json();

    const papers = ids.map(id => {
      const item = summaryData.result?.[id];
      if (!item) return null;
      return {
        pmid:    id,
        title:   item.title || '',
        journal: item.source || '',
        year:    item.pubdate?.split(' ')[0] || '',
        authors: item.authors?.slice(0, 2).map(a => a.name).join(', ') || '',
        url:     `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
      };
    }).filter(Boolean);

    res.json({ papers });
  } catch (err) {
    console.error('[PubMed Error]', err.message);
    res.json({ papers: [] }); // 실패해도 앱은 계속 동작
  }
});

// ── 8. SPA 폴백 (존재하지 않는 경로 → index.html)
app.get('/{*path}', (req, res) => {
  if (!req.path.startsWith('/api')) {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

// ── 8. 에러 핸들러 ───────────────────────────────────
app.use((err, req, res, next) => {
  if (err.message?.includes('CORS')) {
    return res.status(403).json({ error: err.message });
  }
  console.error('[Unhandled Error]', err);
  res.status(500).json({ error: '알 수 없는 오류가 발생했습니다.' });
});

// ── 9. 서버 시작 ────────────────────────────────────
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`✅ MedAI 서버 실행 중: http://localhost:${PORT}`);
  console.log(`   환경: ${process.env.NODE_ENV || 'development'}`);
  console.log(`   API 키: ${process.env.ANTHROPIC_API_KEY ? '✅ 설정됨' : '❌ 없음'}`);
});

module.exports = app;
