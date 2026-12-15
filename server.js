#!/usr/bin/env node
/**
 * 미로찾기 랭킹 서버 (외부 패키지 없이 Node.js 18+ 만 있으면 동작)
 *
 * 실행:   node server.js
 * 접속:   http://localhost:3000   (같은 폴더의 maze_game.html 을 바로 보여줍니다)
 *
 * 환경변수
 *   PORT        서버 포트 (기본 3000)
 *   DATA_FILE   랭킹 저장 파일 경로 (기본 ./rankings.json)
 *   TRUST_PROXY 값이 있으면 X-Forwarded-For 의 IP를 사용 (리버스 프록시 뒤에서 운영할 때)
 *
 * API
 *   GET  /api/rankings?difficulty=easy|normal|hard&mode=single|duo[&limit=10][&playerId=...]
 *   POST /api/rankings  { difficulty, mode, name, score, playerId }
 *   GET  /api/health
 *
 * 한 기기(playerId)당 난이도·모드별로 최고 점수 1개만 저장됩니다.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'rankings.json');

const DIFFS = ['easy', 'normal', 'hard'];
const MODES = ['single', 'duo'];
const MAX_SCORE = 5000;       // 비정상적으로 큰 점수 차단
const KEEP_PER_BOARD = 200;   // 보드(난이도×모드)당 보관 인원
const MAX_BODY = 2048;        // 요청 본문 최대 크기(byte)
const NAME_MAX_WEIGHT = 6;    // 한글 2칸, 영문 1칸 → 한글 3자 / 영문 6자

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// ── 저장소 ────────────────────────────────────────────────
let db = {};
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch (e) { db = {}; }

function saveDb() {
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DATA_FILE); // 쓰는 도중 꺼져도 파일이 깨지지 않도록 교체 방식으로 저장
}

function getBoard(difficulty, mode) {
  const key = difficulty + '_' + mode;
  if (!Array.isArray(db[key])) db[key] = [];
  return db[key];
}

// 점수 높은 순, 같으면 먼저 달성한 사람이 위
function sortBoard(list) {
  list.sort((a, b) => b.score - a.score || a.at - b.at);
}

// ── 입력 검증 ─────────────────────────────────────────────
function nameWeight(name) {
  let w = 0;
  for (const ch of Array.from(name)) w += /[^\x00-\x7F]/.test(ch) ? 2 : 1;
  return w;
}

function validateEntry(body) {
  if (!body || typeof body !== 'object') return '잘못된 요청입니다.';
  if (!DIFFS.includes(body.difficulty)) return 'difficulty 값이 올바르지 않습니다.';
  if (!MODES.includes(body.mode)) return 'mode 값이 올바르지 않습니다.';
  if (typeof body.name !== 'string') return 'name 값이 올바르지 않습니다.';
  const name = body.name.trim();
  if (!name || nameWeight(name) > NAME_MAX_WEIGHT) return '닉네임은 한글 3자 / 영문 6자까지 가능합니다.';
  if (/[\u0000-\u001f\u007f<>]/.test(name)) return '닉네임에 사용할 수 없는 문자가 있습니다.';
  if (!Number.isInteger(body.score) || body.score < 1 || body.score > MAX_SCORE) return 'score 값이 올바르지 않습니다.';
  if (typeof body.playerId !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(body.playerId)) return 'playerId 값이 올바르지 않습니다.';
  return null;
}

// ── 간단한 요청 제한 (IP당 1분에 POST 20회) ─────────────────
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now);
  hits.set(ip, arr);
  return arr.length > 20;
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, arr] of hits) if (!arr.some(t => now - t < 60000)) hits.delete(ip);
}, 60000).unref();

function clientIp(req) {
  if (process.env.TRUST_PROXY) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff;
  }
  return req.socket.remoteAddress || 'unknown';
}

// ── 응답 도우미 ───────────────────────────────────────────
function send(res, status, obj, extra) {
  const headers = Object.assign({ 'Cache-Control': 'no-store' }, CORS, extra || {});
  if (obj === null) {
    res.writeHead(status, headers);
    return res.end();
  }
  headers['Content-Type'] = 'application/json; charset=utf-8';
  res.writeHead(status, headers);
  res.end(JSON.stringify(obj));
}

// ── 핸들러 ────────────────────────────────────────────────
function handleGet(url, res) {
  const difficulty = url.searchParams.get('difficulty');
  const mode = url.searchParams.get('mode');
  if (!DIFFS.includes(difficulty) || !MODES.includes(mode)) {
    return send(res, 400, { error: 'difficulty 또는 mode 값이 올바르지 않습니다.' });
  }
  let limit = parseInt(url.searchParams.get('limit'), 10);
  if (!Number.isFinite(limit)) limit = 10;
  limit = Math.max(1, Math.min(50, limit));

  const pidParam = url.searchParams.get('playerId') || '';
  const pid = /^[A-Za-z0-9_-]{6,64}$/.test(pidParam) ? pidParam : '';

  const list = getBoard(difficulty, mode);
  const entries = list.slice(0, limit).map((e, i) => ({
    rank: i + 1,
    name: e.name,
    score: e.score,
    at: new Date(e.at).toISOString(),
    mine: !!pid && e.pid === pid,
  }));

  let me = null;
  if (pid) {
    const idx = list.findIndex(e => e.pid === pid);
    if (idx >= 0) me = { rank: idx + 1, name: list[idx].name, score: list[idx].score };
  }
  send(res, 200, { difficulty, mode, total: list.length, entries, me });
}

function handlePost(req, res) {
  if (rateLimited(clientIp(req))) {
    return send(res, 429, { error: '요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.' });
  }

  let size = 0;
  let tooLarge = false;
  const chunks = [];
  req.on('data', chunk => {
    if (tooLarge) return;
    size += chunk.length;
    if (size > MAX_BODY) {
      tooLarge = true;
      return send(res, 413, { error: '요청 본문이 너무 큽니다.' }, { Connection: 'close' });
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (tooLarge) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch (e) { return send(res, 400, { error: 'JSON 형식이 올바르지 않습니다.' }); }

    const err = validateEntry(body);
    if (err) return send(res, 400, { error: err });

    const name = body.name.trim();
    const list = getBoard(body.difficulty, body.mode);
    const existing = list.find(e => e.pid === body.playerId);
    let improved = false;

    if (!existing) {
      list.push({ pid: body.playerId, name, score: body.score, at: Date.now() });
      improved = true;
    } else if (body.score > existing.score) {
      existing.name = name;
      existing.score = body.score;
      existing.at = Date.now();
      improved = true;
    }

    sortBoard(list);
    if (list.length > KEEP_PER_BOARD) list.length = KEEP_PER_BOARD;

    try { if (improved) saveDb(); }
    catch (e) {
      console.error('저장 실패:', e.message);
      return send(res, 500, { error: '서버에 저장하지 못했습니다.' });
    }

    const idx = list.findIndex(e => e.pid === body.playerId);
    send(res, 200, {
      ok: true,
      improved,
      rank: idx >= 0 ? idx + 1 : null,
      score: idx >= 0 ? list[idx].score : body.score,
    });
  });
}

// ── 정적 파일 (허용 목록만) ───────────────────────────────
const STATIC = {
  '/': ['maze_game.html', 'text/html; charset=utf-8'],
  '/maze_game.html': ['maze_game.html', 'text/html; charset=utf-8'],
  '/bgm.mp3': ['bgm.mp3', 'audio/mpeg'],
};
function serveStatic(pathname, res) {
  const item = STATIC[pathname];
  if (!item) return send(res, 404, { error: 'not found' });
  fs.readFile(path.join(__dirname, item[0]), (err, data) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': item[1] });
    res.end(data);
  });
}

// ── 서버 ──────────────────────────────────────────────────
const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch (e) { return send(res, 400, { error: 'bad request' }); }

  if (req.method === 'OPTIONS') return send(res, 204, null);
  if (url.pathname === '/api/health') return send(res, 200, { ok: true });
  if (url.pathname === '/api/rankings') {
    if (req.method === 'GET') return handleGet(url, res);
    if (req.method === 'POST') return handlePost(req, res);
    return send(res, 405, { error: 'method not allowed' });
  }
  if (req.method === 'GET') return serveStatic(url.pathname, res);
  send(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log('미로찾기 랭킹 서버 실행 중: http://localhost:' + PORT);
  console.log('저장 파일: ' + DATA_FILE);
});
