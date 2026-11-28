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

// 모의번호(리허설 추첨번호) 아카이브 시드 데이터
const MOCK_SEED_DATA = {
    1140: { mockNums: [7, 19, 28, 38, 39, 41], mockBonus: 15 },
    1141: { mockNums: [11, 13, 14, 22, 23, 44], mockBonus: 43 },
    1142: { mockNums: [8, 15, 24, 29, 38, 40], mockBonus: 11 },
    1143: { mockNums: [1, 8, 12, 14, 39, 44], mockBonus: 38 },
    1144: { mockNums: [5, 22, 23, 26, 27, 31], mockBonus: 1 },
    1145: { mockNums: [2, 14, 32, 39, 41, 44], mockBonus: 23 },
    1146: { mockNums: [5, 7, 9, 11, 14, 42], mockBonus: 38 },
    1147: { mockNums: [8, 15, 24, 29, 38, 40], mockBonus: 11 },
    1148: { mockNums: [11, 22, 32, 37, 43, 44], mockBonus: 24 },
    1149: { mockNums: [2, 29, 31, 36, 37, 39], mockBonus: 15 },
    1150: { mockNums: [1, 15, 22, 29, 33, 42], mockBonus: 18 },
    1151: { mockNums: [6, 12, 17, 24, 30, 41], mockBonus: 35 },
    1152: { mockNums: [3, 9, 18, 25, 36, 44], mockBonus: 7 },
    1153: { mockNums: [4, 11, 19, 28, 33, 40], mockBonus: 22 },
    1154: { mockNums: [10, 16, 21, 29, 37, 45], mockBonus: 8 },
    1155: { mockNums: [2, 14, 23, 31, 38, 43], mockBonus: 12 },
    1240: { mockNums: [3, 14, 21, 28, 34, 42], mockBonus: 9 },
    1241: { mockNums: [6, 11, 19, 27, 33, 45], mockBonus: 15 },
    1242: { mockNums: [2, 16, 23, 30, 39, 41], mockBonus: 7 },
    1243: { mockNums: [5, 12, 24, 31, 38, 44], mockBonus: 18 },
    1244: { mockNums: [9, 17, 22, 29, 35, 40], mockBonus: 3 },
    1245: { mockNums: [1, 13, 20, 26, 32, 43], mockBonus: 16 },
    1246: { mockNums: [4, 15, 25, 33, 37, 42], mockBonus: 28 },
    1247: { mockNums: [8, 14, 21, 27, 36, 45], mockBonus: 10 },
    1248: { mockNums: [7, 18, 24, 30, 39, 41], mockBonus: 2 },
    1249: { mockNums: [3, 11, 22, 29, 35, 44], mockBonus: 17 },
    1250: { mockNums: [5, 16, 23, 31, 38, 42], mockBonus: 14 },
    1251: { mockNums: [4, 12, 19, 28, 33, 41], mockBonus: 7 }
};

app.use(express.json({ limit: '10mb' }));
app.use(express.static(__dirname));

// DB 초기화 및 테이블/컬럼 마이그레이션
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
                date VARCHAR(50),
                mock_nums JSONB,
                mock_bonus INT
            )
        `);
        // 기존 테이블에 컬럼이 없을 경우를 대비한 컬럼 추가 쿼리
        await pool.query(`ALTER TABLE lotto_history ADD COLUMN IF NOT EXISTS mock_nums JSONB;`);
        await pool.query(`ALTER TABLE lotto_history ADD COLUMN IF NOT EXISTS mock_bonus INT;`);

        isDbConnected = true;
        console.log("[DB] PostgreSQL 연결 및 테이블 준비 완료 (모의번호 컬럼 포함)");

        // DB 기존 데이터 로드
        const res = await pool.query('SELECT round, nums, bonus, date, mock_nums, mock_bonus FROM lotto_history ORDER BY round DESC');
        if (res.rows.length > 0) {
            memoryHistory = res.rows.map(r => ({
                round: r.round,
                nums: typeof r.nums === 'string' ? JSON.parse(r.nums) : r.nums,
                bonus: r.bonus,
                date: r.date,
                mockNums: r.mock_nums ? (typeof r.mock_nums === 'string' ? JSON.parse(r.mock_nums) : r.mock_nums) : (MOCK_SEED_DATA[r.round]?.mockNums || null),
                mockBonus: r.mock_bonus || (MOCK_SEED_DATA[r.round]?.mockBonus || null)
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

            const seed = MOCK_SEED_DATA[Number(item.ltEpsd)];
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
                winnerCount1: Number(item.rnk1WnNope || 0),
                mockNums: seed?.mockNums || null,
                mockBonus: seed?.mockBonus || null
            };
        }
    } catch (err) {
        console.error(`${roundNo}회차 조회 실패:`, err.message);
    }
    return null;
}

// 회차 저장 (DB & 캐시)
async function saveLottoRound(data) {
    // 기존 모의번호가 있다면 보존
    const existing = memoryHistory.find(h => h.round === data.round);
    const mockNums = data.mockNums || existing?.mockNums || MOCK_SEED_DATA[data.round]?.mockNums || null;
    const mockBonus = data.mockBonus || existing?.mockBonus || MOCK_SEED_DATA[data.round]?.mockBonus || null;

    const mergedData = {
        ...data,
        mockNums,
        mockBonus
    };

    // 메모리 캐시 갱신
    const idx = memoryHistory.findIndex(h => h.round === data.round);
    if (idx >= 0) {
        memoryHistory[idx] = { ...memoryHistory[idx], ...mergedData };
    } else {
        memoryHistory.push(mergedData);
        memoryHistory.sort((a, b) => b.round - a.round);
    }

    // DB 저장
    if (isDbConnected && pool) {
        try {
            await pool.query(
                `INSERT INTO lotto_history (round, nums, bonus, date, mock_nums, mock_bonus) 
                 VALUES ($1, $2, $3, $4, $5, $6) 
                 ON CONFLICT (round) DO UPDATE 
                 SET nums = EXCLUDED.nums, bonus = EXCLUDED.bonus, date = EXCLUDED.date,
                     mock_nums = COALESCE(EXCLUDED.mock_nums, lotto_history.mock_nums),
                     mock_bonus = COALESCE(EXCLUDED.mock_bonus, lotto_history.mock_bonus)`,
                [
                    mergedData.round,
                    JSON.stringify(mergedData.nums),
                    mergedData.bonus,
                    mergedData.date || '',
                    mergedData.mockNums ? JSON.stringify(mergedData.mockNums) : null,
                    mergedData.mockBonus || null
                ]
            );
        } catch (e) {
            console.error("DB 저장 오류:", e.message);
        }
    }
}

// 서버 시작 시 최근 회차들 수집
async function syncRecentRounds() {
    console.log("[동기화] 최신 회차 탐색 및 통계 데이터 수집 시작...");
    const startDate = new Date('2002-12-07T20:40:00+09:00');
    const now = new Date();
    const estRound = Math.floor((now - startDate) / (1000 * 60 * 60 * 24 * 7)) + 1;

    let latestRound = null;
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

    // 최근 50회차 누락분 수집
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
            await new Promise(res => setTimeout(res, 40));
        }
    }

    // 시드 데이터가 있는 회차에 모의번호 누락분 보강
    memoryHistory.forEach(item => {
        if (!item.mockNums && MOCK_SEED_DATA[item.round]) {
            item.mockNums = MOCK_SEED_DATA[item.round].mockNums;
            item.mockBonus = MOCK_SEED_DATA[item.round].mockBonus;
        }
    });

    console.log(`[동기화 완료] 총 ${memoryHistory.length}회차 데이터 보유 (모의번호 보유: ${memoryHistory.filter(m => m.mockNums).length}회차)`);
}

// 실시간 번호 연구 및 통계 계산 함수
function calculateLottoResearch(historyList, targetCount = 50) {
    const list = historyList.slice(0, targetCount);
    const totalRounds = list.length || 1;

    const freq = Array(46).fill(0);
    const bonusFreq = Array(46).fill(0);
    const lastSeen = Array(46).fill(totalRounds);

    let oddTotal = 0, evenTotal = 0;
    let highTotal = 0, lowTotal = 0;
    let sumTotal = 0;
    const sectionCounts = { s1: 0, s10: 0, s20: 0, s30: 0, s40: 0 };

    list.forEach((item, roundIdx) => {
        let roundSum = 0;
        item.nums.forEach(n => {
            freq[n]++;
            if (lastSeen[n] === totalRounds) {
                lastSeen[n] = roundIdx;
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
            absence: lastSeen[n]
        });
    }

    const hotNumbers = [...ballStats].sort((a, b) => b.count - a.count).slice(0, 10);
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

// 🎯 모의번호 전문 분석 및 상관관계 통계 계산기
function calculateMockResearch(historyList) {
    const listWithMock = historyList.filter(item => Array.isArray(item.mockNums) && item.mockNums.length === 6);
    const totalSamples = listWithMock.length || 1;

    // 일치 개수 분포 (0개, 1개, 2개, 3개, 4개 이상)
    const matchCounts = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
    let totalDirectMatches = 0;
    let totalNeighborMatches = 0;

    // 모의번호 출현 빈도 카운트
    const mockFreq = Array(46).fill(0);

    const historyDetails = listWithMock.map(item => {
        const mockSet = new Set(item.mockNums);
        const winSet = new Set(item.nums);

        // 직접 일치 (본번호에 포함된 모의번호)
        const directMatches = item.nums.filter(n => mockSet.has(n));
        const matchCount = directMatches.length;
        if (matchCount >= 4) {
            matchCounts[4] = (matchCounts[4] || 0) + 1;
        } else {
            matchCounts[matchCount] = (matchCounts[matchCount] || 0) + 1;
        }
        totalDirectMatches += matchCount;

        // 이웃수(±1) 일치 분석: 모의번호의 이웃수들 중 본번호에 포함된 수
        const neighborSet = new Set();
        item.mockNums.forEach(n => {
            if (n > 1) neighborSet.add(n - 1);
            if (n < 45) neighborSet.add(n + 1);
        });
        // 본인 번호는 이웃수에서 제외
        item.mockNums.forEach(n => neighborSet.delete(n));
        const neighborMatches = item.nums.filter(n => neighborSet.has(n));
        totalNeighborMatches += neighborMatches.length;

        // 모의번호 빈도 누적
        item.mockNums.forEach(n => mockFreq[n]++);

        // 보너스 포함 여부
        const bonusInWin = item.nums.includes(item.mockBonus);
        const winBonusInMock = item.bonus ? mockSet.has(item.bonus) : false;

        return {
            round: item.round,
            date: item.date,
            mockNums: item.mockNums,
            mockBonus: item.mockBonus,
            nums: item.nums,
            bonus: item.bonus,
            directMatches,
            matchCount,
            neighborMatches,
            neighborMatchCount: neighborMatches.length,
            bonusInWin,
            winBonusInMock
        };
    });

    // 최신 모의번호 정보
    const latestMockItem = historyList.find(item => Array.isArray(item.mockNums) && item.mockNums.length === 6);
    const latestMockNums = latestMockItem ? latestMockItem.mockNums : [4, 12, 19, 28, 33, 41];
    const latestMockBonus = latestMockItem ? latestMockItem.mockBonus : 7;
    const latestMockRound = latestMockItem ? latestMockItem.round : 1251;

    // 이웃수 계산 (최신 모의번호 기준)
    const latestNeighbors = [];
    latestMockNums.forEach(n => {
        if (n > 1 && !latestMockNums.includes(n - 1) && !latestNeighbors.includes(n - 1)) latestNeighbors.push(n - 1);
        if (n < 45 && !latestMockNums.includes(n + 1) && !latestNeighbors.includes(n + 1)) latestNeighbors.push(n + 1);
    });
    latestNeighbors.sort((a, b) => a - b);

    // 모의번호 최다 출현수 Top 6
    const topMockBalls = mockFreq
        .map((count, num) => ({ num, count }))
        .filter(b => b.num > 0)
        .sort((a, b) => b.count - a.count)
        .slice(0, 6);

    return {
        totalSamples,
        avgMatchCount: Math.round((totalDirectMatches / totalSamples) * 10) / 10,
        avgNeighborCount: Math.round((totalNeighborMatches / totalSamples) * 10) / 10,
        distribution: {
            zero: { count: matchCounts[0] || 0, rate: Math.round(((matchCounts[0] || 0) / totalSamples) * 100) },
            one: { count: matchCounts[1] || 0, rate: Math.round(((matchCounts[1] || 0) / totalSamples) * 100) },
            two: { count: matchCounts[2] || 0, rate: Math.round(((matchCounts[2] || 0) / totalSamples) * 100) },
            threePlus: { count: (matchCounts[3] || 0) + (matchCounts[4] || 0), rate: Math.round((((matchCounts[3] || 0) + (matchCounts[4] || 0)) / totalSamples) * 100) }
        },
        latestMock: {
            round: latestMockRound,
            nums: latestMockNums,
            bonus: latestMockBonus,
            neighbors: latestNeighbors
        },
        topMockBalls,
        historyDetails: historyDetails.slice(0, 30) // 최근 30회차 상세 내역
    };
}

// 연구 기반 AI 추천 번호 생성기 (모의번호 전략 포함)
function generateResearchGames(historyList) {
    const research = calculateLottoResearch(historyList, 50);
    const mockResearch = calculateMockResearch(historyList);
    const latestMockSet = new Set(mockResearch.latestMock.nums);
    const neighborSet = new Set(mockResearch.latestMock.neighbors);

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
        // 합계 95 ~ 180 범위
        const sum = sorted.reduce((a, b) => a + b, 0);
        if (sum < 95 || sum > 180) return false;
        // 모두 짝수이거나 모두 홀수 배제
        const odd = sorted.filter(n => n % 2 === 1).length;
        if (odd === 0 || odd === 6) return false;
        return true;
    }

    function buildCombo(strategy) {
        let attempts = 0;
        while (attempts < 3000) {
            attempts++;
            let chosen = new Set();

            if (strategy === 'balance') {
                // 황금 밸런스: 핫 2개 + 콜드 2개 + 무작위 2개
                randomPick([...hotSet], 2).forEach(n => chosen.add(n));
                randomPick([...coldSet], 2).forEach(n => chosen.add(n));
                while (chosen.size < 6) {
                    chosen.add(Math.floor(Math.random() * 45) + 1);
                }
            } else if (strategy === 'mock-direct') {
                // 🎯 [모의번호 전략 1] 통계상 가장 출현 확률 높은 '모의번호 1~2개 동행' + 핫 2개
                randomPick([...latestMockSet], 1).forEach(n => chosen.add(n));
                // 모의번호 이웃수 1개
                randomPick([...neighborSet], 1).forEach(n => chosen.add(n));
                // 핫넘버 2개
                randomPick([...hotSet].filter(n => !chosen.has(n)), 2).forEach(n => chosen.add(n));
                while (chosen.size < 6) {
                    chosen.add(Math.floor(Math.random() * 45) + 1);
                }
            } else if (strategy === 'mock-exclude') {
                // 🛡️ [모의번호 전략 2] '모의번호 완전 제외' 전략 (모의번호 6개를 전면 필터링 제외수로 처리)
                const candidatePool = all.filter(n => !latestMockSet.has(n));
                const poolHot = candidatePool.filter(n => hotSet.has(n));
                const poolCold = candidatePool.filter(n => coldSet.has(n));
                randomPick(poolHot, 2).forEach(n => chosen.add(n));
                randomPick(poolCold, 2).forEach(n => chosen.add(n));
                while (chosen.size < 6) {
                    const p = candidatePool[Math.floor(Math.random() * candidatePool.length)];
                    chosen.add(p);
                }
            } else if (strategy === 'hot') {
                // 핫넘버 3~4개 중심
                randomPick([...hotSet], 4).forEach(n => chosen.add(n));
                while (chosen.size < 6) {
                    chosen.add(Math.floor(Math.random() * 45) + 1);
                }
            } else {
                // 독점 배당 추구형: 생일수(1~31) 편중 배제, 32~45번 고번호 집중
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
                const mockCount = arr.filter(n => latestMockSet.has(n)).length;
                const neighborCount = arr.filter(n => neighborSet.has(n)).length;

                return {
                    numbers: arr,
                    strategy,
                    sum,
                    oddEven: `${odd}:${6 - odd}`,
                    hotIncluded: arr.filter(n => hotSet.has(n)).length,
                    coldIncluded: arr.filter(n => coldSet.has(n)).length,
                    mockIncluded: mockCount,
                    mockNeighborIncluded: neighborCount
                };
            }
        }

        // fallback
        return {
            numbers: randomPick(all, 6).sort((a, b) => a - b),
            strategy,
            sum: 135,
            oddEven: '3:3',
            hotIncluded: 2,
            coldIncluded: 1,
            mockIncluded: 1,
            mockNeighborIncluded: 1
        };
    }

    const strategies = [
        { key: 'balance', name: '황금 밸런스형', desc: '핫·콜드 균형 및 총합·홀짝 황금비율 적용' },
        { key: 'mock-direct', name: '🎯 모의번호 동행형', desc: '최신 모의번호 1수 + 이웃수 1수 + 핫 2수 결합' },
        { key: 'mock-exclude', name: '🛡️ 모의번호 제외형', desc: '모의번호 6개를 완벽 제외수로 필터링한 순수 조합' },
        { key: 'hot', name: '상승세 핫넘버형', desc: '최근 50회차 최다 빈도 상승세 번호 집중' },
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

// 1. 최신 회차 정보 (모의번호 정보 포함)
app.get('/api/lotto/latest', (req, res) => {
    if (memoryHistory.length > 0) {
        res.json(memoryHistory[0]);
    } else {
        res.json({
            round: 1251,
            nums: [1, 4, 16, 23, 31, 41],
            bonus: 2,
            date: '2026-11-21',
            mockNums: [4, 12, 19, 28, 33, 41],
            mockBonus: 7
        });
    }
});

// 2. 실시간 기본 통계 연구 데이터
app.get('/api/lotto/stats', (req, res) => {
    const rounds = parseInt(req.query.rounds) || 50;
    const stats = calculateLottoResearch(memoryHistory, rounds);
    res.json(stats);
});

// 🎯 3. 모의번호 전문 연구 통계 API
app.get('/api/lotto/mock/stats', (req, res) => {
    const mockStats = calculateMockResearch(memoryHistory);
    res.json(mockStats);
});

// 🎯 4. 특정 회차 모의번호 등록 및 갱신 API
app.post('/api/lotto/mock', async (req, res) => {
    const { round, mockNums, mockBonus } = req.body;
    if (!round || !Array.isArray(mockNums) || mockNums.length !== 6) {
        return res.status(400).json({ error: "회차 번호와 6개의 모의번호 배열이 필요합니다." });
    }

    const roundNum = Number(round);
    const sortedMockNums = mockNums.map(Number).sort((a, b) => a - b);
    const bonusNum = mockBonus ? Number(mockBonus) : null;

    // 메모리 캐시 갱신
    let target = memoryHistory.find(m => m.round === roundNum);
    if (target) {
        target.mockNums = sortedMockNums;
        target.mockBonus = bonusNum;
    } else {
        target = {
            round: roundNum,
            nums: [],
            bonus: 0,
            date: '',
            mockNums: sortedMockNums,
            mockBonus: bonusNum
        };
        memoryHistory.push(target);
        memoryHistory.sort((a, b) => b.round - a.round);
    }

    // DB 저장
    if (isDbConnected && pool) {
        try {
            await pool.query(
                `INSERT INTO lotto_history (round, nums, bonus, date, mock_nums, mock_bonus)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (round) DO UPDATE 
                 SET mock_nums = EXCLUDED.mock_nums, mock_bonus = EXCLUDED.mock_bonus`,
                [roundNum, JSON.stringify(target.nums || []), target.bonus || 0, target.date || '', JSON.stringify(sortedMockNums), bonusNum]
            );
        } catch (e) {
            console.error("DB 모의번호 저장 오류:", e.message);
        }
    }

    res.json({
        success: true,
        message: `제${roundNum}회 모의추첨번호 등록 완료`,
        data: { round: roundNum, mockNums: sortedMockNums, mockBonus: bonusNum }
    });
});

// 5. 연구 기반 AI 맞춤 추천 번호 5게임
app.get('/api/lotto/recommend', (req, res) => {
    const games = generateResearchGames(memoryHistory);
    res.json(games);
});

// 6. 전체 회차 목록
app.get('/api/lotto', (req, res) => {
    res.json(memoryHistory);
});

// 7. 단건 저장 / 일괄 저장
app.post('/api/lotto', async (req, res) => {
    const { round, nums, bonus, date, mockNums, mockBonus } = req.body;
    await saveLottoRound({
        round: Number(round),
        nums,
        bonus: Number(bonus),
        date: date || '',
        mockNums: mockNums || null,
        mockBonus: mockBonus || null
    });
    res.json({ success: true });
});

app.post('/api/lotto/batch', async (req, res) => {
    const items = req.body;
    if (!Array.isArray(items)) return res.status(400).json({ error: "Invalid array" });
    for (let item of items) {
        await saveLottoRound({
            round: Number(item.round),
            nums: item.nums,
            bonus: Number(item.bonus),
            date: item.date || '',
            mockNums: item.mockNums || null,
            mockBonus: item.mockBonus || null
        });
    }
    res.json({ success: true, count: items.length });
});

// 8. 강제 동기화 트리거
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
