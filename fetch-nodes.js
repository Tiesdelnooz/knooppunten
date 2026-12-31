/**
 * fetch-nodes.js
 * Haalt alle fietsknooppunten op voor NL+BE via Overpass API
 * en slaat ze op als nodes.json met centrale coördinaat + individuele locaties.
 *
 * Veiligheid: nodes.json wordt alleen overschreven als de nieuwe data de controles
 * doorstaat (geen Overpass-fout, geen gedeeltelijke download, geen gaten t.o.v. de
 * vorige versie). Bij een mislukte controle blijft het bestaande bestand ongemoeid.
 *
 * Gebruik:  node fetch-nodes.js
 *           node fetch-nodes.js --force   (sla de vergelijking met de vorige versie over)
 */

const { writeFileSync, readFileSync, existsSync, renameSync } = require('fs');
const { join } = require('path');
const https = require('https');

const OUTPUT_PATH = join(__dirname, 'nodes.json');
const DEDUP_RADIUS = 150;           // meter
const VALID_REF = /^\d{1,3}$/;      // echte knooppuntnummers; weert o.a. "Hbf", "Paal12", "x"
const MIN_RAW_NODES = 10000;        // absolute ondergrens
const MAX_DROP_VS_PREVIOUS = 0.10;  // maximaal 10% minder punten dan de vorige versie
const GRID_CELL_DEG = 0.5;          // gebieden voor de controle op gaten
const GRID_MIN_PREVIOUS = 20;       // alleen gebieden die eerder minstens zoveel punten hadden
const GRID_MAX_DROP = 0.5;          // een gebied mag niet meer dan de helft kwijtraken

const HOSTS = ['overpass-api.de', 'overpass.kumi.systems'];
const MAX_TRIES_PER_HOST = 3;

// NL + BE
const QUERY = '[out:json][timeout:180];node["rcn_ref"](49.5,2.5,53.7,7.3);out body;';

const sleep = ms => new Promise(r => setTimeout(r, ms));

function post(hostname, query) {
  return new Promise((resolve, reject) => {
    const body = 'data=' + encodeURIComponent(query);
    const req = https.request({
      hostname,
      path: '/api/interpreter',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'knooppunten-app/1.0'
      }
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const data = Buffer.concat(chunks).toString();
        if (res.statusCode !== 200) reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        else resolve(data);
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Overpass geeft bij een time-out soms HTTP 200 met gedeeltelijke data en een "remark".
// Dat geldt hier als mislukt.
function parseOverpass(raw) {
  const data = JSON.parse(raw);
  if (data.remark) throw new Error(`Overpass meldt: ${data.remark}`);
  if (!Array.isArray(data.elements)) throw new Error('Onverwacht antwoord van Overpass (geen elements)');
  return data;
}

async function fetchFromOverpass() {
  let lastError;
  for (const host of HOSTS) {
    for (let attempt = 1; attempt <= MAX_TRIES_PER_HOST; attempt++) {
      try {
        console.log(`Ophalen via ${host} (poging ${attempt})...`);
        return parseOverpass(await post(host, QUERY));
      } catch (err) {
        lastError = err;
        console.log(`  mislukt: ${err.message}`);
        if (attempt < MAX_TRIES_PER_HOST) await sleep(10000 * attempt);
      }
    }
  }
  throw lastError;
}

function haversine(a, b) {
  const R = 6371e3;
  const p1 = a.lat * Math.PI / 180, p2 = b.lat * Math.PI / 180;
  const dp = (b.lat - a.lat) * Math.PI / 180;
  const dl = (b.lon - a.lon) * Math.PI / 180;
  const x = Math.sin(dp/2)**2 + Math.cos(p1)*Math.cos(p2)*Math.sin(dl/2)**2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1-x));
}

// Splitst de ruwe punten in geldige knooppunten en afgekeurde refs.
function filterValid(rawNodes) {
  const valid = [], rejected = [];
  for (const n of rawNodes) {
    if (VALID_REF.test(n.tags.rcn_ref)) valid.push(n);
    else rejected.push(n.tags.rcn_ref);
  }
  return { valid, rejected };
}

// Groepeert per rcn_ref en voegt punten binnen DEDUP_RADIUS samen.
function buildGroups(rawNodes) {
  const byRef = new Map();
  for (const node of rawNodes) {
    const ref = node.tags.rcn_ref;
    if (!byRef.has(ref)) byRef.set(ref, []);
    byRef.get(ref).push(node);
  }

  const groups = [];
  byRef.forEach((nodes, ref) => {
    let clusters = nodes.map(n => [n]);
    let changed = true;
    while (changed) {
      changed = false;
      const merged = [];
      const used = new Set();
      for (let i = 0; i < clusters.length; i++) {
        if (used.has(i)) continue;
        let group = clusters[i];
        for (let j = i + 1; j < clusters.length; j++) {
          if (used.has(j)) continue;
          const shouldMerge = group.some(a => clusters[j].some(b => haversine(a, b) <= DEDUP_RADIUS));
          if (shouldMerge) {
            group = group.concat(clusters[j]);
            used.add(j);
            changed = true;
          }
        }
        merged.push(group);
        used.add(i);
      }
      clusters = merged;
    }
    clusters.forEach(cluster => groups.push({ ref, nodes: cluster }));
  });

  return groups.map(g => {
    const avgLat = g.nodes.reduce((s, n) => s + n.lat, 0) / g.nodes.length;
    const avgLon = g.nodes.reduce((s, n) => s + n.lon, 0) / g.nodes.length;
    return {
      ref: g.ref,
      lat: Math.round(avgLat * 1e6) / 1e6,
      lon: Math.round(avgLon * 1e6) / 1e6,
      locations: g.nodes.map(n => ({
        id: n.id,
        lat: Math.round(n.lat * 1e6) / 1e6,
        lon: Math.round(n.lon * 1e6) / 1e6
      }))
    };
  });
}

// ─── Controles ────────────────────────────────────────────

function countPoints(nodes) {
  return nodes.reduce((s, n) => s + n.locations.length, 0);
}

function gridCounts(nodes) {
  const cells = new Map();
  for (const n of nodes) {
    for (const l of n.locations) {
      const key = `${Math.floor(l.lat / GRID_CELL_DEG)}_${Math.floor(l.lon / GRID_CELL_DEG)}`;
      cells.set(key, (cells.get(key) || 0) + 1);
    }
  }
  return cells;
}

// Geeft een lijst met problemen terug; leeg = goed.
function validate(newNodes, previousNodes) {
  const problems = [];
  const points = countPoints(newNodes);

  if (points < MIN_RAW_NODES) {
    problems.push(`Slechts ${points} punten (minimaal ${MIN_RAW_NODES} verwacht)`);
  }

  if (previousNodes) {
    const prevPoints = countPoints(previousNodes);
    if (points < prevPoints * (1 - MAX_DROP_VS_PREVIOUS)) {
      problems.push(`${points} punten, tegen ${prevPoints} in de vorige versie (meer dan ${MAX_DROP_VS_PREVIOUS * 100}% minder)`);
    }
    const prevCells = gridCounts(previousNodes);
    const newCells = gridCounts(newNodes);
    prevCells.forEach((prevCount, key) => {
      if (prevCount < GRID_MIN_PREVIOUS) return;
      const now = newCells.get(key) || 0;
      if (now < prevCount * GRID_MAX_DROP) {
        problems.push(`Gebied ${key}: ${now} punten, was ${prevCount}`);
      }
    });
  }
  return problems;
}

function loadPrevious() {
  if (!existsSync(OUTPUT_PATH)) return null;
  try {
    return JSON.parse(readFileSync(OUTPUT_PATH, 'utf8')).nodes || null;
  } catch (err) {
    console.log(`Let op: bestaande nodes.json is onleesbaar (${err.message}); vergelijking overgeslagen.`);
    return null;
  }
}

// Schrijf eerst naar een tijdelijk bestand en hernoem daarna, zodat nodes.json nooit half geschreven is.
function writeAtomic(path, text) {
  const tmp = path + '.tmp';
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
}

async function main() {
  const force = process.argv.includes('--force');
  console.log('Knooppunten ophalen voor NL+BE...');
  console.log('Dit kan 30-60 seconden duren.\n');
  const startTime = Date.now();

  let data;
  try {
    data = await fetchFromOverpass();
  } catch (err) {
    console.error('\nFout: ophalen mislukt:', err.message);
    console.error('nodes.json is NIET aangepast.');
    process.exit(1);
  }

  const rawNodes = data.elements.filter(n => n.tags && n.tags.rcn_ref);
  console.log(`${rawNodes.length} ruwe nodes ontvangen van Overpass`);

  const { valid, rejected } = filterValid(rawNodes);
  if (rejected.length) {
    console.log(`${rejected.length} punten afgekeurd (geen geldig nummer): ${[...new Set(rejected)].join(', ')}`);
  }

  const nodes = buildGroups(valid);

  const previous = loadPrevious();
  const problems = validate(nodes, force ? null : previous);
  if (problems.length) {
    console.error('\nControle mislukt, nodes.json is NIET aangepast:');
    problems.forEach(p => console.error('  - ' + p));
    console.error('\nProbeer het later opnieuw. Alleen als je zeker weet dat de nieuwe data klopt: node fetch-nodes.js --force');
    process.exit(1);
  }

  if (previous && JSON.stringify(previous) === JSON.stringify(nodes)) {
    console.log('\nGeen wijzigingen ten opzichte van de vorige versie; nodes.json blijft zoals hij is.');
    return;
  }

  const json = JSON.stringify({ generated: new Date().toISOString(), count: nodes.length, nodes });
  writeAtomic(OUTPUT_PATH, json);

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\nKlaar! ${nodes.length} knooppunten opgeslagen in nodes.json`);
  console.log(`Bestandsgrootte: ${(json.length / 1024).toFixed(0)} KB`);
  console.log(`Tijd: ${elapsed}s`);
  console.log('\nZet nodes.json in je GitHub repo naast index.html.');
}

if (require.main === module) main();

module.exports = { filterValid, buildGroups, validate, parseOverpass };
