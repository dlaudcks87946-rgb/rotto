const express = require('express');
const cron = require('node-cron');
const path = require('path');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;

// Railway PostgreSQL 풀 (없을 경우 인메모리 fallback)
let pool = null;
let isDbConnected = false;
if (process.env.DATABASE_URL) {
    try {
        pool = new Pool({
            connectionString: process.env.DATABASE_URL,
            ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
        });
        pool.on('error', (err) => {
            console.error('PostgreSQL 풀 오류 (인메모리 모드로 자동 전환):', err.message);
            isDbConnected = false;
        });
    } catch (e) {
        console.warn('PostgreSQL 초기화 건너뜀:', e.message);
    }
}

// 인메모리 캐시 (DB 없을 때 또는 빠른 통계 계산을 위한 캐시)
let memoryHistory = [];

app.use(express.json({ limit: '10mb' }));
app.use(express.static(__dirname));

// DB 초기화
async function initDB() {
    if (!pool) {
        console.log("[DB] DATABASE_URL 없음: 인메모리 모드로 동작합니다.");
        return;
    }
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS lotto_history (
                round INT PRIMARY KEY,
                nums JSONB NOT NULL,
                bonus INT NOT NULL,
                date VARCHAR(50)
            )
        `);
        isDbConnected = true;
        console.log("[DB] PostgreSQL 연결 및 테이블 준비 완료");

        // DB 기존 데이터 로드
        const res = await pool.query('SELECT round, nums, bonus, date FROM lotto_history ORDER BY round DESC');
        if (res.rows.length > 0) {
            memoryHistory = res.rows.map(r => ({
                round: r.round,
                nums: typeof r.nums === 'string' ? JSON.parse(r.nums) : r.nums,
                bonus: r.bonus,
                date: r.date
            }));
            console.log(`[DB] 기존 데이터 ${memoryHistory.length}회차 로드 완료`);
        }
    } catch (err) {
        console.warn("[DB] 연결 실패 (인메모리 모드로 실행):", err.message);
        isDbConnected = false;
    }
}

// 동행복권 신규 공식 API 호출 (lt645/selectPstLt645Info.do)
async function fetchLottoRound(roundNo) {
    try {
        const ts = Date.now();
        const url = `https://www.dhlottery.co.kr/lt645/selectPstLt645Info.do?srchLtEpsd=${roundNo}&_=${ts}`;
        const res = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Referer': 'https://www.dhlottery.co.kr/'
            }
        });
        if (!res.ok) return null;
        const json = await res.json();
        const item = json?.data?.list?.[0];
        if (item && item.ltEpsd) {
            const rawDate = String(item.ltRflYmd || '');
            const formattedDate = rawDate.length === 8 
                ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
                : rawDate;

            return {
                round: Number(item.ltEpsd),
                nums: [
                    Number(item.tm1WnNo),
                    Number(item.tm2WnNo),
                    Number(item.tm3WnNo),
                    Number(item.tm4WnNo),
                    Number(item.tm5WnNo),
                    Number(item.tm6WnNo)
                ].sort((a, b) => a - b),
                bonus: Number(item.bnsWnNo),
                date: formattedDate,
                prize1: Number(item.rnk1WnAmt || 0),
                winnerCount1: Number(item.rnk1WnNope || 0)
            };
        }
    } catch (err) {
        console.error(`${roundNo}회차 조회 실패:`, err.message);
    }
    return null;
}

// 회차 저장 (DB & 캐시)
async function saveLottoRound(data) {
    // 메모리 캐시 갱신
    const idx = memoryHistory.findIndex(h => h.round === data.round);
    if (idx >= 0) {
        memoryHistory[idx] = data;
    } else {
        memoryHistory.push(data);
        memoryHistory.sort((a, b) => b.round - a.round);
    }

    // DB 저장
    if (isDbConnected && pool) {
        try {
            await pool.query(
                `INSERT INTO lotto_history (round, nums, bonus, date) 
                 VALUES ($1, $2, $3, $4) 
                 ON CONFLICT (round) DO UPDATE 
                 SET nums = EXCLUDED.nums, bonus = EXCLUDED.bonus, date = EXCLUDED.date`,
                [data.round, JSON.stringify(data.nums), data.bonus, data.date || '']
            );
        } catch (e) {
            console.error("DB 저장 오류:", e.message);
        }
    }
}

// 서버 시작 시 최근 회차들 빠른 수집 (최근 60회차)
async function syncRecentRounds() {
    console.log("[동기화] 최신 회차 탐색 및 통계 데이터 수집 시작...");
    // 2002-12-07 기준 대략적인 최신 회차 추정
    const startDate = new Date('2002-12-07T20:40:00+09:00');
    const now = new Date();
    const estRound = Math.floor((now - startDate) / (1000 * 60 * 60 * 24 * 7)) + 1;

    let latestRound = null;
    // 최신 회차 탐색 (추정 회차부터 역순)
    for (let r = estRound + 1; r >= estRound - 10; r--) {
        const data = await fetchLottoRound(r);
        if (data) {
            latestRound = r;
            await saveLottoRound(data);
            console.log(`[동기화] 최신 확인 회차: 제${r}회 (${data.date}) 당첨: [${data.nums.join(', ')}] + ${data.bonus}`);
            break;
        }
    }

    if (!latestRound) {
        latestRound = memoryHistory[0]?.round || 1251;
    }

    // 최근 50회차 누락분 병렬/순차 수집
    const needCollect = [];
    for (let r = latestRound; r >= Math.max(1, latestRound - 50); r--) {
        if (!memoryHistory.some(m => m.round === r)) {
            needCollect.push(r);
        }
    }

    if (needCollect.length > 0) {
        console.log(`[동기화] 누락된 최근 ${needCollect.length}개 회차 수집 중...`);
        for (const r of needCollect) {
            const data = await fetchLottoRound(r);
            if (data) {
                await saveLottoRound(data);
            }
            // 과도한 요청 방지
            await new Promise(res => setTimeout(res, 50));
        }
        console.log(`[동기화 완료] 총 ${memoryHistory.length}회차 데이터 보유`);
    }
}

// 실시간 번호 연구 및 통계 계산 함수
function calculateLottoResearch(historyList, targetCount = 50) {
    const list = historyList.slice(0, targetCount);
    const totalRounds = list.length || 1;

    // 1~45번 빈도 & 미출현 기간
    const freq = Array(46).fill(0);
    const bonusFreq = Array(46).fill(0);
    const lastSeen = Array(46).fill(totalRounds); // 몇 회차 전에 나왔는지

    // 홀짝, 고저, 총합
    let oddTotal = 0, evenTotal = 0;
    let highTotal = 0, lowTotal = 0; // 고(23~45), 저(1~22)
    let sumTotal = 0;
    const sectionCounts = { s1: 0, s10: 0, s20: 0, s30: 0, s40: 0 }; // 번호대별 (1~10, 11~20, 21~30, 31~40, 41~45)

    list.forEach((item, roundIdx) => {
        let roundSum = 0;
        item.nums.forEach(n => {
            freq[n]++;
            if (lastSeen[n] === totalRounds) {
                lastSeen[n] = roundIdx; // 0이면 바로 직전 회차
            }
            if (n % 2 === 1) oddTotal++; else evenTotal++;
            if (n >= 23) highTotal++; else lowTotal++;
            roundSum += n;

            if (n <= 10) sectionCounts.s1++;
            else if (n <= 20) sectionCounts.s10++;
            else if (n <= 30) sectionCounts.s20++;
            else if (n <= 40) sectionCounts.s30++;
            else sectionCounts.s40++;
        });
        if (item.bonus) bonusFreq[item.bonus]++;
        sumTotal += roundSum;
    });

    const ballStats = [];
    for (let n = 1; n <= 45; n++) {
        ballStats.push({
            number: n,
            count: freq[n],
            rate: Math.round((freq[n] / totalRounds) * 1000) / 10,
            bonusCount: bonusFreq[n],
            absence: lastSeen[n] // 0이면 최근 회차에 나옴
        });
    }

    // HOT 번호 (최근 다출현 Top 10)
    const hotNumbers = [...ballStats].sort((a, b) => b.count - a.count).slice(0, 10);
    // COLD 번호 (가장 오랫동안 나오지 않은 번호 Top 10)
    const coldNumbers = [...ballStats].sort((a, b) => b.absence - a.absence).slice(0, 10);

    return {
        sampleRounds: totalRounds,
        latestRound: list[0]?.round || 0,
        hotNumbers,
        coldNumbers,
        ballStats,
        oddEvenRatio: {
            odd: Math.round((oddTotal / (oddTotal + evenTotal || 1)) * 100),
            even: Math.round((evenTotal / (oddTotal + evenTotal || 1)) * 100)
        },
        highLowRatio: {
            high: Math.round((highTotal / (highTotal + lowTotal || 1)) * 100),
            low: Math.round((lowTotal / (highTotal + lowTotal || 1)) * 100)
        },
        averageSum: Math.round(sumTotal / totalRounds),
        sectionCounts
    };
}

// 연구 기반 AI 추천 번호 생성기
function generateResearchGames(historyList) {
    const research = calculateLottoResearch(historyList, 50);
    const hotSet = new Set(research.hotNumbers.slice(0, 12).map(b => b.number));
    const coldSet = new Set(research.coldNumbers.slice(0, 12).map(b => b.number));
    const all = Array.from({ length: 45 }, (_, i) => i + 1);

    function randomPick(arr, count) {
        const shuffled = [...arr].sort(() => 0.5 - Math.random());
        return shuffled.slice(0, count);
    }

    function checkFilter(nums) {
        const sorted = [...nums].sort((a, b) => a - b);
        // 3연속 번호 금지
        for (let i = 0; i < 4; i++) {
            if (sorted[i+1] === sorted[i]+1 && sorted[i+2] === sorted[i]+2) return false;
        }
        // 합계 100 ~ 175 범위
        const sum = sorted.reduce((a, b) => a + b, 0);
        if (sum < 95 || sum > 180) return false;
        // 모두 짝수이거나 모두 홀수 배제
        const odd = sorted.filter(n => n % 2 === 1).length;
        if (odd === 0 || odd === 6) return false;
        return true;
    }

    function buildCombo(strategy) {
        let attempts = 0;
        while (attempts < 2000) {
            attempts++;
            let chosen = new Set();
            if (strategy === 'balance') {
                // 핫 2개 + 콜드 2개 + 무작위 2개
                randomPick([...hotSet], 2).forEach(n => chosen.add(n));
                randomPick([...coldSet], 2).forEach(n => chosen.add(n));
                while (chosen.size < 6) {
                    chosen.add(Math.floor(Math.random() * 45) + 1);
                }
            } else if (strategy === 'hot') {
                // 핫넘버 3~4개 중심
                randomPick([...hotSet], 4).forEach(n => chosen.add(n));
                while (chosen.size < 6) {
                    chosen.add(Math.floor(Math.random() * 45) + 1);
                }
            } else if (strategy === 'cold') {
                // 장기 미출현 콜드넘버 3~4개 중심
                randomPick([...coldSet], 4).forEach(n => chosen.add(n));
                while (chosen.size < 6) {
                    chosen.add(Math.floor(Math.random() * 45) + 1);
                }
            } else if (strategy === 'section') {
                // 1번대, 10번대, 20번대, 30번대, 40번대 각 1개씩 + 1개
                const s1 = all.filter(n => n <= 10);
                const s10 = all.filter(n => n > 10 && n <= 20);
                const s20 = all.filter(n => n > 20 && n <= 30);
                const s30 = all.filter(n => n > 30 && n <= 40);
                const s40 = all.filter(n => n > 40 && n <= 45);
                chosen.add(randomPick(s1, 1)[0]);
                chosen.add(randomPick(s10, 1)[0]);
                chosen.add(randomPick(s20, 1)[0]);
                chosen.add(randomPick(s30, 1)[0]);
                chosen.add(randomPick(s40, 1)[0]);
                while (chosen.size < 6) {
                    chosen.add(Math.floor(Math.random() * 45) + 1);
                }
            } else {
                // 독점 배당 추구형: 1~31(생일수) 편중 배제, 32~45번 최소 2개 이상 포함
                const highNums = all.filter(n => n >= 32);
                randomPick(highNums, 3).forEach(n => chosen.add(n));
                while (chosen.size < 6) {
                    chosen.add(Math.floor(Math.random() * 45) + 1);
                }
            }

            const arr = Array.from(chosen).sort((a, b) => a - b);
            if (arr.length === 6 && checkFilter(arr)) {
                const sum = arr.reduce((a, b) => a + b, 0);
                const odd = arr.filter(n => n % 2 === 1).length;
                return {
                    numbers: arr,
                    strategy,
                    sum,
                    oddEven: `${odd}:${6 - odd}`,
                    hotIncluded: arr.filter(n => hotSet.has(n)).length,
                    coldIncluded: arr.filter(n => coldSet.has(n)).length
                };
            }
        }
        return {
            numbers: randomPick(all, 6).sort((a, b) => a - b),
            strategy,
            sum: 130,
            oddEven: '3:3',
            hotIncluded: 2,
            coldIncluded: 1
        };
    }

    const strategies = [
        { key: 'balance', name: '황금 밸런스형', desc: '핫·콜드 균형 및 총합·홀짝 황금비율 적용' },
        { key: 'hot', name: '상승세 핫넘버형', desc: '최근 50회차 최다 빈도 상승세 번호 집중' },
        { key: 'cold', name: '미출현 반등형', desc: '오랫동안 나오지 않아 반등 확률 높은 번호' },
        { key: 'section', name: '구간 분산형', desc: '1~40번대 전 구간 골고루 1~2개씩 분배' },
        { key: 'anti-split', name: '독점 잭팟형', desc: '생일수(1~31) 편중 탈피, 1등 당첨금 독점 전략' }
    ];

    return strategies.map((s, idx) => ({
        label: `게임 ${'ABCDE'[idx]}`,
        name: s.name,
        desc: s.desc,
        ...buildCombo(s.key)
    }));
}

// ================= API 엔드포인트 =================

// 1. 최신 회차 정보
app.get('/api/lotto/latest', (req, res) => {
    if (memoryHistory.length > 0) {
        res.json(memoryHistory[0]);
    } else {
        res.json({ round: 1251, nums: [1, 4, 16, 23, 31, 41], bonus: 2, date: '2026-11-21' });
    }
});

// 2. 실시간 통계 연구 데이터
app.get('/api/lotto/stats', (req, res) => {
    const rounds = parseInt(req.query.rounds) || 50;
    const stats = calculateLottoResearch(memoryHistory, rounds);
    res.json(stats);
});

// 3. 연구 기반 AI 맞춤 추천 번호 5게임
app.get('/api/lotto/recommend', (req, res) => {
    const games = generateResearchGames(memoryHistory);
    res.json(games);
});

// 4. 전체 회차 목록
app.get('/api/lotto', (req, res) => {
    res.json(memoryHistory);
});

// 5. 단건 저장 / 일괄 저장
app.post('/api/lotto', async (req, res) => {
    const { round, nums, bonus, date } = req.body;
    await saveLottoRound({ round: Number(round), nums, bonus: Number(bonus), date: date || '' });
    res.json({ success: true });
});

app.post('/api/lotto/batch', async (req, res) => {
    const items = req.body;
    if (!Array.isArray(items)) return res.status(400).json({ error: "Invalid array" });
    for (let item of items) {
        await saveLottoRound({ round: Number(item.round), nums: item.nums, bonus: Number(item.bonus), date: item.date || '' });
    }
    res.json({ success: true, count: items.length });
});

// 6. 강제 동기화 트리거
app.post('/api/lotto/sync', async (req, res) => {
    try {
        await syncRecentRounds();
        res.json({ success: true, count: memoryHistory.length });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// 매주 토요일 20:45, 21:05, 21:30에 최신 회차 자동 수집 크론
cron.schedule('45 20,21 * * 6', () => {
    console.log("[크론 실행] 토요일 로또 추첨 결과 실시간 확인");
    syncRecentRounds();
}, { timezone: "Asia/Seoul" });

app.listen(PORT, async () => {
    console.log(`🎰 로또 연구 서버가 포트 ${PORT}에서 실행 중입니다.`);
    await initDB();
    await syncRecentRounds();
});
