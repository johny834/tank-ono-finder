#!/usr/bin/env node
/**
 * Fetches Tank ONO daily price snapshots for the last 180 days
 * and writes data/history.json plus data/current.json.
 *
 * Run: node scripts/build-history.js
 */

const fs = require('fs');
const path = require('path');

const API = process.env.PRICE_ARCHIVE_URL || 'https://tank-ono.cz/cz/index.php?page=archiv';
const DAYS = 180;
const STEP = 1;           // every day
const CONCURRENCY = 5;    // parallel requests
const DELAY_MS = 500;     // delay between batches (respectful)
const MIN_HISTORY_RATIO = 0.8;

async function fetchDay(date) {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const yyyy = date.getFullYear();
  const body = `txtDate=${dd}/${mm}/${yyyy}&hod=12&min=00`;

  const resp = await fetch(API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0 (compatible; TankONOFinder/1.0)',
      'Accept': 'text/html',
    },
    body,
  });
  if (!resp.ok) return null;
  const html = await resp.text();
  return parseHTML(html, `${yyyy}-${mm}-${dd}`);
}

async function fetchCurrent() {
  const now = new Date();
  const minutes = Math.floor(now.getMinutes() / 10) * 10;
  const dd = String(now.getDate()).padStart(2, '0');
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const yyyy = now.getFullYear();
  const body = `txtDate=${dd}/${mm}/${yyyy}&hod=${now.getHours()}&min=${String(minutes).padStart(2, '0')}`;

  const resp = await fetch(API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0 (compatible; TankONOFinder/1.0)',
      'Accept': 'text/html',
    },
    body,
  });
  if (!resp.ok) return null;
  const html = await resp.text();
  const parsed = parseHTML(html, `${yyyy}-${mm}-${dd}`);
  if (!parsed) return null;

  const fetchedAt = new Date().toISOString();
  return {
    updated: fetchedAt,
    lastSuccessAt: fetchedAt,
    requestedAt: `${yyyy}-${mm}-${dd}T${String(now.getHours()).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`,
    validity: [parsed.vf, parsed.vt].filter(Boolean).join(' – '),
    prices: {
      natural95: parsed.n95,
      natural95premium: parsed.n95p,
      natural98: parsed.n98,
      diesel: parsed.die,
      dieselplus: parsed.diep,
      adblue: parsed.adb,
      lpg: parsed.lpg,
    },
  };
}

function parseHTML(html, isoDate) {
  // Validity
  const vm = html.match(/platnost\s+od:\s*([\d/: ]+?)(?:\s+do:\s*([\d/: ]+))?(?:<\/div>|$)/i);
  const validFrom = vm ? vm[1].trim() : '';
  const validTo = vm?.[2] ? vm[2].trim() : '';

  // Find price table
  const tableMatch = html.match(/<table[^>]*class="cenik"[^>]*>([\s\S]*?)<\/table>/i);
  if (!tableMatch) return null;
  const tableHTML = tableMatch[0];

  // Find CZK/Kč row
  const rows = tableHTML.match(/<tr[^>]*>([\s\S]*?)<\/tr>/gi);
  if (!rows) return null;

  let cells = null;
  for (const row of rows) {
    const tds = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1].replace(/&nbsp;/g, '').replace(/<[^>]+>/g, '').trim());
    if (!tds.length) continue;
    if (/^K[čc]$/i.test(tds[0]) || /^CZK$/i.test(tds[0])) { cells = tds; break; }
  }

  if (!cells) {
    for (const row of rows) {
      const tds = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(m => m[1].replace(/&nbsp;/g, '').replace(/<[^>]+>/g, '').trim());
      if (tds.length >= 9) { cells = tds; break; }
    }
  }

  if (!cells || cells.length < 9) return null;

  const get = i => {
    if (i >= cells.length) return null;
    const v = cells[i].replace(/\s+/g, '').trim();
    return (!v || v === '–' || v === '-' || v === ',') ? null : v;
  };

  const entry = {
    d: isoDate,
    vf: validFrom,
    vt: validTo,
    n95: get(2),
    n95p: get(3),
    n98: get(4),
    die: get(6),
    diep: get(8),
    adb: get(9),
    lpg: get(10),
  };

  // Skip if all prices null
  if (!entry.n95 && !entry.die && !entry.lpg) return null;
  return entry;
}

async function runBatch(dates) {
  return Promise.all(dates.map(d => fetchDay(d).catch(() => null)));
}

function readJsonIfExists(file) {
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function isValidHistorySnapshot(data) {
  return !!(data && Array.isArray(data.prices) && data.prices.length > 0);
}

function lastSuccessAt(data) {
  return data?.lastSuccessAt || data?.updated || null;
}

function keepCurrentFallback(previousCurrent, reason) {
  if (!previousCurrent?.prices) return false;
  const kept = {
    ...previousCurrent,
    lastSuccessAt: lastSuccessAt(previousCurrent),
    fallbackUsed: true,
    fallbackReason: reason,
  };
  return kept;
}

async function main() {
  const now = new Date();
  const allDates = [];
  for (let i = DAYS; i >= 0; i -= STEP) {
    const dt = new Date(now);
    dt.setDate(dt.getDate() - i);
    allDates.push(dt);
  }

  console.log(`Fetching ${allDates.length} days (concurrency=${CONCURRENCY})...`);
  const results = [];

  for (let i = 0; i < allDates.length; i += CONCURRENCY) {
    const batch = allDates.slice(i, i + CONCURRENCY);
    const batchResults = await runBatch(batch);
    batchResults.forEach(r => { if (r) results.push(r); });
    const pct = Math.round((i + batch.length) / allDates.length * 100);
    process.stdout.write(`\r  ${pct}% (${results.length} data points)`);
    if (i + CONCURRENCY < allDates.length) await new Promise(r => setTimeout(r, DELAY_MS));
  }

  console.log(`\nFetched ${results.length} daily data points.`);

  const snapshots = results.sort((a, b) => a.d.localeCompare(b.d));
  console.log(`Using ${snapshots.length} daily snapshots.`);

  const outDir = process.env.PRICE_DATA_DIR || path.join(__dirname, '..', 'data');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const outFile = path.join(outDir, 'history.json');
  const fallbackFile = path.join(outDir, 'history-last-valid.json');
  const currentFile = path.join(outDir, 'current.json');
  const previous = readJsonIfExists(outFile);
  const lastValid = readJsonIfExists(fallbackFile);
  const previousCurrent = readJsonIfExists(currentFile);

  let failed = false;

  try {
    const current = await fetchCurrent();
    if (current?.prices?.natural95 || current?.prices?.diesel || current?.prices?.lpg) {
      fs.writeFileSync(currentFile, JSON.stringify(current));
      console.log(`Written current price snapshot to ${currentFile}`);
    } else {
      throw new Error('current snapshot missing price data');
    }
  } catch (e) {
    failed = true;
    const kept = keepCurrentFallback(previousCurrent, e.message || 'fetch failed');
    if (kept) {
      fs.writeFileSync(currentFile, JSON.stringify(kept));
      console.error('Current snapshot fetch failed, kept previous current.json as fallback.');
    } else {
      console.error(`Current snapshot fetch failed and no previous current.json exists: ${e.message}`);
    }
  }

  const previousCount = isValidHistorySnapshot(previous) ? previous.prices.length
    : isValidHistorySnapshot(lastValid) ? lastValid.prices.length
    : 0;
  const historyComplete = snapshots.length > 0 && (previousCount === 0 || snapshots.length >= Math.ceil(previousCount * MIN_HISTORY_RATIO));

  let output;
  if (historyComplete) {
    const fetchedAt = new Date().toISOString();
    output = {
      updated: fetchedAt,
      lastSuccessAt: fetchedAt,
      days: DAYS,
      count: snapshots.length,
      prices: snapshots,
    };
    fs.writeFileSync(outFile, JSON.stringify(output));
    fs.writeFileSync(fallbackFile, JSON.stringify(output));
    console.log(`Written fresh history to ${outFile} (${(fs.statSync(outFile).size / 1024).toFixed(1)} KB)`);
    console.log(`Updated fallback snapshot ${fallbackFile}`);
  } else {
    failed = true;
    const reason = snapshots.length === 0
      ? 'build returned no valid price points'
      : `build returned only ${snapshots.length} price points`;
    if (isValidHistorySnapshot(previous)) {
      output = {
        ...previous,
        lastSuccessAt: lastSuccessAt(previous),
        fallbackUsed: 'history.json',
        fallbackReason: reason,
      };
      fs.writeFileSync(outFile, JSON.stringify(output));
      console.error('History fetch failed, kept existing history.json as fallback.');
    } else if (isValidHistorySnapshot(lastValid)) {
      output = {
        ...lastValid,
        lastSuccessAt: lastSuccessAt(lastValid),
        fallbackUsed: 'history-last-valid.json',
        fallbackReason: reason,
      };
      fs.writeFileSync(outFile, JSON.stringify(output));
      console.error('History fetch failed, restored last valid snapshot to history.json.');
    } else {
      throw new Error('No valid fresh history and no valid fallback snapshot available.');
    }
  }

  if (failed) {
    console.error('Price update failed. Last valid data was preserved.');
    process.exit(1);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
