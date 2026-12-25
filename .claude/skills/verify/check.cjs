#!/usr/bin/env node
// 使い方: node check.cjs [--static] [--url 公開URL] [--root サイトのフォルダー]
const fs = require('fs'), path = require('path'), os = require('os'), vm = require('vm');
const http = require('http'), crypto = require('crypto');
const { execSync } = require('child_process');

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; };
const root = path.resolve(opt('--root') || path.join(__dirname, '../../..'));
const liveUrl = opt('--url');
let failures = 0;
function report(name, problems, detail = '') {
  if (problems.length) failures++;
  console.log(`${problems.length ? 'NG' : 'OK'}  ${name}${detail ? ` (${detail})` : ''}`);
  problems.slice(0, 10).forEach(p => console.log(`      - ${p}`));
  if (problems.length > 10) console.log(`      ほか ${problems.length - 10} 件`);
}
const file = p => path.join(root, p);

function loadData() {
  const src = fs.readFileSync(file('public-data.js'), 'utf8');
  const names = ['archiveShows', 'archiveVenues', 'flyerCatalog', 'reviewedFlyerCatalog', 'uploadedFlyerCatalog', 'initialUserEdits', 'initialRecordState'];
  const pick = names.map(n => `${n}: typeof ${n} === 'undefined' ? undefined : ${n}`).join(',');
  return vm.runInNewContext(`${src}\n;({${pick}})`, { window: {} }, { timeout: 5000 });
}

function staticChecks(d) {
  const shows = d.archiveShows, ids = new Set(), bad = [];
  const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
  if (!shows.length) bad.push('公演が0件');
  for (const s of shows) {
    if (!s.id || ids.has(s.id)) bad.push(`IDが空か重複: ${s.id}`);
    ids.add(s.id);
    if (!validDate(s.date)) bad.push(`${s.id}: 日付が不正 ${s.date}`);
    if (s.endDate && (!validDate(s.endDate) || s.endDate < s.date)) bad.push(`${s.id}: 終了日が不正 ${s.endDate}`);
    if (!s.bands?.length) bad.push(`${s.id}: 名義が空`);
  }
  report('公演データ', bad, `${shows.length}件`);

  const venueBad = Object.entries(d.archiveVenues)
    .filter(([, v]) => !(Math.abs(v[0]) <= 90 && Math.abs(v[1]) <= 180)).map(([n]) => `座標が不正: ${n}`);
  report('会場の座標', venueBad, `${Object.keys(d.archiveVenues).length}会場`);
  const unplaced = shows.filter(s => !d.archiveVenues[s.venue]);
  if (unplaced.length) console.log(`情報 地図に出ない公演 ${unplaced.length}件: ${[...new Set(unplaced.map(s => s.venue || '会場名なし'))].slice(0, 8).join('、')}`);

  const flyerBad = [];
  const images = new Set(fs.readFileSync(file('public-data.js'), 'utf8').match(/assets\/[\w./-]+\.(?:webp|png|jpe?g)/g));
  for (const catalog of [d.flyerCatalog, d.reviewedFlyerCatalog, d.uploadedFlyerCatalog])
    for (const id of Object.keys(catalog || {})) if (!ids.has(id)) flyerBad.push(`存在しない公演のフライヤー: ${id}`);
  for (const p of images) {
    if (!fs.existsSync(file(p))) { flyerBad.push(`画像がない: ${p}`); continue; }
    const b = fs.readFileSync(file(p));
    if (p.endsWith('.webp') && (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP' || b.readUInt32LE(4) + 8 > b.length))
      flyerBad.push(`画像が壊れている: ${p}`);
  }
  report('フライヤー画像', flyerBad, `${images.size}ファイル`);

  const leaks = [];
  const states = { ...Object.fromEntries(shows.filter(s => s.unannounced).map(s => [s.id, { unannounced: true, area: s.venue }])), ...d.initialRecordState?.edits };
  const hidden = Object.entries(states).filter(([, state]) => state.unannounced);
  for (const [id, state] of hidden) {
    const s = shows.find(x => x.id === id), edit = d.initialUserEdits?.edits?.[id];
    for (const r of [s, edit]) if (r && ((r.event && r.event !== '未解禁') || d.archiveVenues[r.venue] || r.note || r.flyerInfo || r.sourceUrl || (r.venue && r.venue !== state.area))) { leaks.push(`${id}: 会場や公演名などが残っている`); break; }
    if ([d.flyerCatalog, d.reviewedFlyerCatalog, d.uploadedFlyerCatalog].some(c => c?.[id]?.length)) leaks.push(`${id}: フライヤーが残っている`);
  }
  report('未解禁情報の混入', leaks, `未解禁の印がある公演 ${hidden.length}件`);

  const refs = [];
  for (const page of ['index.html', 'sources.html'])
    for (const [, ref] of fs.readFileSync(file(page), 'utf8').matchAll(/(?:src|href)="([^"#]+)"/g)) {
      if (/^[a-z]+:/i.test(ref) || ref === './') continue;
      const [p, q] = ref.split('?');
      if (!fs.existsSync(file(p))) { refs.push(`${page}: ファイルがない ${p}`); continue; }
      const v = /^v=([0-9a-f]{16})$/.exec(q || '')?.[1];
      if (v && crypto.createHash('sha256').update(fs.readFileSync(file(p))).digest('hex').slice(0, 16) !== v)
        refs.push(`${page}: ${p} の ?v= が中身と違う`);
    }
  report('ファイル参照と ?v=', refs);
}

function serve() {
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.txt': 'text/plain' };
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    const f = path.join(root, p);
    if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

function loadPlaywright() {
  const places = [root, process.cwd()];
  try { places.push(execSync('npm root -g', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()); } catch {}
  for (const name of ['playwright', '@playwright/test']) {
    try { return require(name); } catch {}
    try { return require(require.resolve(name, { paths: places })); } catch {}
    try { return require(path.join(places.at(-1), name)); } catch {}
  }
  throw new Error('Playwright が見つからない');
}

// index.html が指定する版のパッケージを npm から取得する
function unpkgFile(url, tmp) {
  const m = /^https:\/\/unpkg\.com\/([\w.-]+)@([\w.-]+)\/([^?]+)/.exec(url);
  if (!m) return null;
  const dir = path.join(tmp, `${m[1]}-${m[2]}`);
  if (!fs.existsSync(dir)) {
    execSync(`npm pack ${m[1]}@${m[2]} --silent`, { cwd: tmp, stdio: ['ignore', 'ignore', 'pipe'], timeout: 60000 });
    fs.mkdirSync(dir);
    execSync(`tar -xzf ${m[1]}-${m[2]}.tgz -C ${m[1]}-${m[2]}`, { cwd: tmp });
  }
  return path.join(dir, 'package', m[3]);
}

async function browserChecks(d) {
  const { chromium } = loadPlaywright();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'liveyears-verify-'));
  const server = liveUrl ? null : await serve();
  const url = liveUrl || `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  try {
    if (!liveUrl) for (const [, u] of fs.readFileSync(file('index.html'), 'utf8').matchAll(/"(https:\/\/unpkg\.com\/[^"]+)"/g)) unpkgFile(u, out);
    const deleted = Object.values(d.initialRecordState?.edits || {}).filter(s => s.deleted).length;
    const expected = d.archiveShows.length - deleted;
    for (const [name, width, height] of [['desktop', 1280, 900], ['mobile', 390, 844]]) {
      const bad = [], errors = [];
      const step = async (label, fn) => { try { const r = await fn(); if (r) bad.push(`${label}: ${r}`); } catch (e) { bad.push(`${label}: ${e.message.split('\n')[0]}`); } };
      const page = await browser.newPage({ viewport: { width, height } });
      page.setDefaultTimeout(8000);
      page.on('pageerror', e => errors.push(`JSエラー: ${e.message}`));
      page.on('console', m => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(`コンソール: ${m.text()}`); });
      page.on('response', r => { if (r.status() >= 400 && !r.url().includes('tile.openstreetmap')) errors.push(`HTTP ${r.status()}: ${r.url()}`); });
      page.on('requestfailed', r => { if (!r.url().includes('tile.openstreetmap') && r.failure()?.errorText !== 'net::ERR_ABORTED') errors.push(`読み込めない: ${r.url()} ${r.failure()?.errorText}`); });
      await page.route('https://tile.openstreetmap.org/**', r => r.fulfill({ status: 204 }));
      if (!liveUrl) await page.route('https://unpkg.com/**', r => r.fulfill({ path: unpkgFile(r.request().url(), out) }));
      const overflow = async () => { const n = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth); return n > 1 && `${n}px 横にはみ出している`; };
      const count = async () => +(await page.textContent('#total'));

      await page.goto(url, { waitUntil: 'load', timeout: 45000 });
      await step('一覧', async () => { const rows = await page.locator('#list .live-row').count(), n = await count(); return (rows !== expected || n !== expected) && `データ${expected}件に対して 表示${rows}行・合計${n}件`; });
      await step('地図', async () => { await page.waitForSelector('#map .leaflet-marker-icon'); });
      await step('横幅', overflow);
      await page.screenshot({ path: path.join(out, `${name}.png`) });
      await step('検索', async () => {
        await page.fill('#record-search', 'zzz該当なしzzz'); if (await count() !== 0) return '絞り込まれない';
        await page.click('#record-search-clear'); if (await count() !== expected) return 'クリアで元に戻らない';
      });
      await step('年の切り替え', async () => {
        const y = d.archiveShows[0].date.slice(0, 4); await page.selectOption('#year', y);
        const dates = await page.evaluate(() => filtered.map(s => s.date));
        const wrong = !dates.length || dates.some(x => !x.startsWith(y)) || dates.length !== await count();
        await page.selectOption('#year', 'all'); return wrong && `${y}年の絞り込みが違う`;
      });
      await step('会場一覧', async () => {
        await page.click('#venues-tab'); if (!await page.locator('#venues-list .venue-row:visible').count()) return '会場が出ない';
        const o = await overflow(); await page.click('#records-tab'); return o;
      });
      await step('フライヤー拡大', async () => {
        await page.locator('#list [data-flyer]').first().click();
        await page.waitForFunction(() => { const i = document.getElementById('flyer-image'); return i.complete && i.naturalWidth > 0; });
        await page.screenshot({ path: path.join(out, name === 'desktop' ? 'dialog.png' : 'dialog-mobile.png') });
        await page.click('#flyer-close'); if (await page.locator('#flyer-dialog').evaluate(x => x.open)) return '閉じない';
      });
      await step('テーマ切り替え', async () => {
        const get = () => page.evaluate(() => document.documentElement.dataset.theme), before = await get();
        await page.locator('[data-theme-toggle]').first().click(); return await get() === before && '切り替わらない';
      });
      report(`画面 ${name} ${width}px`, [...bad, ...new Set(errors)]);
      await page.close();
    }
  } finally { await browser.close(); server?.close(); }
  console.log(`スクリーンショット: ${out}`);
}

(async () => {
  console.log(`対象: ${liveUrl || root}`);
  if (liveUrl) console.log('注意 公開ページの画面を手元のデータの件数と比べる。手元を公開版と同じ状態にしておく。');
  const d = loadData();
  staticChecks(d);
  if (args.includes('--static')) console.log('未確認 画面(--static のため)');
  else await browserChecks(d);
  console.log(failures ? `\n問題あり: ${failures}項目` : '\n合格');
  process.exitCode = failures ? 1 : 0;
})().catch(e => { console.error(`\n確認を実行できなかった: ${e.message}`); process.exitCode = 2; });
