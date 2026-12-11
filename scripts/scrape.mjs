// Reads the public cat listings of rescue centres near Rotherhithe (SE16)
// and writes site/data/cats.json for the dashboard. No dependencies: Node 20+.
//
// Run:  node scripts/scrape.mjs
//
// If a shelter's site is down or changes shape, its previous cats are kept
// and the shelter is flagged "stale" so the dashboard can say so.

import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'site', 'data', 'cats.json');
const UA = 'Mozilla/5.0 (compatible; NearbyCatsDashboard/1.0; personal adoption dashboard)';
const NOW = new Date().toISOString();

// Centre of the search: Rotherhithe / Greenland Dock area (approximate on purpose).
const ORIGIN = { label: 'Rotherhithe, SE16', lat: 51.495, lng: -0.037 };

const SHELTERS = [
  {
    id: 'celia-lewisham',
    org: 'Celia Hammond Animal Trust',
    name: 'Celia Hammond – Lewisham',
    address: '233-235 Lewisham Way, London',
    postcode: 'SE4 1UY',
    lat: 51.470745, lng: -0.028956,
    phone: '020 8691 2100',
    email: 'lewisham@celiahammond.org',
    listUrl: 'https://www.celiahammond.org/adoption/lewisham/',
    visit: 'Rescue centre and vet clinic. Call or email first to arrange a visit.',
  },
  {
    id: 'celia-canning-town',
    org: 'Celia Hammond Animal Trust',
    name: 'Celia Hammond – Canning Town',
    address: '151-153 Barking Road, London',
    postcode: 'E16 4HQ',
    lat: 51.517834, lng: 0.012226,
    phone: '020 7474 8811',
    email: 'helloadoptions@celiahammond.org',
    listUrl: 'https://www.celiahammond.org/adoption/canning-town/',
    visit: 'Rescue centre and vet clinic. Call or email first to arrange a visit.',
  },
  {
    id: 'cp-blackheath',
    org: 'Cats Protection',
    name: 'Cats Protection – Blackheath & Deptford',
    address: 'Volunteer branch (cats live in foster homes around SE3 / SE8)',
    postcode: 'SE3',
    lat: 51.47667, lng: 0.021299,
    approx: true,
    phone: '03000 120 285',
    email: 'enquiries@mitcham.cats.org.uk',
    listUrl: 'https://www.cats.org.uk/blackheath#AdoptACat',
    visit: 'No walk-in centre. Leave a message on the helpline and a volunteer arranges a meeting.',
  },
  {
    id: 'battersea',
    org: 'Battersea Dogs & Cats Home',
    name: 'Battersea – London centre',
    address: '4 Battersea Park Road, London',
    postcode: 'SW8 4AA',
    lat: 51.478716, lng: -0.14486,
    phone: null,
    email: 'cat.rehoming@battersea.org.uk',
    listUrl: 'https://www.battersea.org.uk/cats/cat-rehoming-gallery?field_animal_location_value%5B1%5D=1',
    visit: 'Rehoming is by appointment. Register online first, then the team gets in touch.',
  },
];

// Places whose listings cannot be read automatically; shown as plain links.
const MORE_LINKS = [
  { name: 'RSPCA – Find a Pet', note: 'Search cats by postcode across RSPCA branches', url: 'https://www.rspca.org.uk/findapet' },
  { name: 'Cats Protection – Find a Cat', note: 'All Cats Protection cats within 15 miles of a postcode', url: 'https://www.cats.org.uk/adopt-a-cat/find-a-cat' },
  { name: 'Cat Chat – London rescues', note: 'Directory of smaller independent London cat rescues', url: 'https://www.catchat.org/index.php/cat-rescue-centres-east-london' },
];

/* ---------------------------------------------------------------- helpers */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, { json = false, tries = 3 } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-GB,en;q=0.9', Accept: json ? 'application/json' : 'text/html,*/*' },
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return { body: json ? await res.json() : await res.text(), headers: res.headers };
    } catch (e) {
      lastErr = e;
      await sleep(1500 * (i + 1));
    }
  }
  throw lastErr;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        try { out[i] = await fn(items[i], i); } catch (e) { out[i] = null; console.warn('  detail failed:', e.message); }
        await sleep(250);
      }
    })
  );
  return out;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', hellip: '…' };
function decode(s = '') {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);
}
const clean = (s = '') => decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Flatten HTML to "a|b|c" text so label/value pairs are easy to match. */
function flat(html) {
  return decode(
    html
      .replace(/<(script|style|svg|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, '|')
  ).replace(/\s+/g, ' ').replace(/(\|\s*)+/g, '|');
}

function miles(a, b) {
  const R = 3958.8, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 };
const NUM = `(\\d+(?:\\.\\d+)?|${Object.keys(WORDS).join('|')})`;
const toNum = (s) => (s.toLowerCase() in WORDS ? WORDS[s.toLowerCase()] : parseFloat(s));
const UNIT = { week: 12 / 52, month: 1, year: 12, yr: 12 };

/** Best-effort age (in months) from free text such as "a lovely ten-month-old girl". */
function ageFromText(text) {
  const pats = [
    new RegExp(`\\b${NUM}(?:\\s+and\\s+a\\s+half)?[\\s-]*(week|month|year|yr)s?[\\s-]*old\\b`, 'i'),
    new RegExp(`\\b(?:aged?|around|about|approximately|approx\\.?)\\s+${NUM}\\s*(week|month|year|yr)s?\\b`, 'i'),
    new RegExp(`\\b${NUM}\\s*(week|month|year|yr)s?\\s+of\\s+age\\b`, 'i'),
    new RegExp(`\\b${NUM}[\\s-]*(week|month|year|yr)s?[\\s-]+(?:siblings?|brothers?|sisters?|kittens?|cats?|male|female|boy|girl)\\b`, 'i'),
  ];
  for (const p of pats) {
    const m = text.match(p);
    if (m) {
      const half = /and\s+a\s+half/i.test(m[0]) ? 0.5 : 0;
      return Math.round((toNum(m[1]) + half) * UNIT[m[2].toLowerCase()] * 10) / 10;
    }
  }
  return null;
}

function ageLabel(months) {
  if (months == null) return null;
  if (months < 1) return 'A few weeks old';
  if (months < 24) return `${Math.round(months)} month${Math.round(months) === 1 ? '' : 's'}`;
  const y = Math.floor(months / 12);
  return `${y} years`;
}

function stageOf(months, hintText = '') {
  if (months != null) return months < 12 ? 'kitten' : months >= 132 ? 'senior' : 'adult';
  const [name, text = ''] = Array.isArray(hintText) ? hintText : [hintText];
  if (/\bkittens?\b/i.test(name)) return 'kitten';
  // Whichever description comes first in the opening lines wins.
  const head = text.slice(0, 300);
  const hits = [
    ['senior', head.search(/\b(elderly|older (?:male|female|cat|boy|girl|lady|gent))\b/i)],
    ['adult', head.search(/\b(young adult|adult cat|young (?:male|female|cat|mother|mum|tabby|boy|girl)|mother cats?)\b/i)],
    ['kitten', head.search(/\bkittens?\b/i)],
  ].filter(([, i]) => i >= 0).sort((a, b) => a[1] - b[1]);
  return hits.length ? hits[0][0] : 'unknown';
}

function sexFromText(text, isGroup) {
  const f = (text.match(/\b(she|her|hers|girls?|females?|sisters?|mother|mum|daughters?|lady)\b/gi) || []).length;
  const m = (text.match(/\b(he|him|his|boys?|males?|brothers?|sons?|gent|lad)\b/gi) || []).length;
  if (!f && !m) return null;
  if (f && !m) return 'F';
  if (m && !f) return 'M';
  if (isGroup) return 'mixed';
  if (f >= m * 3) return 'F';
  if (m >= f * 3) return 'M';
  return null;
}

/** First sentence or so of a description, kept short: the shelter's page has the full story. */
function blurb(text, max = 130) {
  const t = (text || '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const first = t.match(/^.{20,}?[.!?](?=\s|$)/);
  let s = first ? first[0] : t;
  if (s.length > max) s = s.slice(0, max).replace(/\s+\S*$/, '') + '…';
  return s;
}

/* ---------------------------------------------------------------- sources */

async function scrapeCelia(prev) {
  const cats = [];
  for (let page = 1; page <= 10; page++) {
    const url = `https://www.celiahammond.org/wp-json/wp/v2/cat-list?per_page=100&page=${page}&_embed=wp:featuredmedia`;
    const { body, headers } = await get(url, { json: true });
    for (const p of body) {
      const loc = (p.class_list || []).find((c) => c.startsWith('location-'));
      const shelterId = loc === 'location-lewisham' ? 'celia-lewisham' : loc === 'location-canning-town' ? 'celia-canning-town' : null;
      if (!shelterId) continue;
      const rawTitle = clean(p.title?.rendered);
      if (/\bhomed\b/i.test(rawTitle)) continue;
      const reserved = /\b(reserved|on hold)\b/i.test(rawTitle);
      const name = rawTitle
        .replace(/\s*[-–—(]*\s*\b(reserved|fostered|in foster|on hold|priority)\b\s*\)?/gi, '')
        .replace(/\s*[-–—]?\s*\bfound\b.*$/i, '')
        .replace(/[“”"]/g, '')
        .replace(/[\s!.…–—-]+$/, '')
        .trim() || rawTitle;
      const media = p._embedded?.['wp:featuredmedia']?.[0];
      const sizes = media?.media_details?.sizes || {};
      const img = (sizes.medium_large || sizes.large || sizes.medium)?.source_url || media?.source_url || null;
      cats.push({
        id: `celia:${p.id}`, shelterId, name, url: p.link, img, reserved,
        firstSeen: p.date_gmt ? p.date_gmt + 'Z' : null,
        _modified: p.modified_gmt, _rawTitle: rawTitle,
      });
    }
    if (page >= Number(headers.get('x-wp-totalpages') || 1)) break;
    await sleep(2000);
  }

  // One at a time, 2 seconds apart: the site's robots.txt asks for "Crawl-delay: 2".
  // Only new or edited listings are fetched, so after the first run this is a handful of pages.
  await pool(cats, 1, async (c) => {
    const old = prev.get(c.id);
    let d = old && old._modified === c._modified && old._detail ? old._detail : null;
    if (!d) {
      await sleep(2000);
      const { body } = await get(c.url);
      let t = flat(body);
      const a = t.search(/\|\s*back to all [^|]*cats\s*\|/i);
      const b = t.search(/\|\s*You can also contact us online/i);
      t = a >= 0 ? t.slice(a, b > a ? b : a + 4000).replace(/^\|[^|]*\|/, '') : '';
      const parts = t.split('|').map((s) => s.trim()).filter(Boolean);
      const key = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (parts[0] && [c.name, c._rawTitle].some((n) => key(n) === key(parts[0]))) parts.shift();
      let text = parts.join(' ');
      // Drop a repeated decorated title ("Vinnie - RESERVED! Vinnie is…") but not the start of a sentence.
      for (const n of [c._rawTitle, c._rawTitle.replace(/–|—/g, '-')]) {
        const rest = text.startsWith(n) ? text.slice(n.length).replace(/^[\s!.:…-]+/, '') : null;
        if (rest && /^[A-Z"“]/.test(rest) && n !== c.name) { text = rest; break; }
      }
      text = text.replace(/^[\s!.:…-]*(new arrivals?\s*[:!-]?\s*)?/i, '');
      const head = text.slice(0, 160);
      const isGroup = /\b(and|kittens|friends|family)\b|&|,/i.test(c.name);
      // Keep only what the dashboard needs; the full story stays on the shelter's own page.
      d = {
        age: ageFromText(text),
        stageHint: stageOf(null, [c.name, text]),
        sex: sexFromText(text, isGroup),
        blurb: blurb(text),
        notCat: /\b(rabbit|guinea pig|hamster|dog|puppy)\b/i.test(head) && !/\bcats?\b|\bkittens?\b/i.test(head),
      };
    }
    delete c._rawTitle;
    // The age was written when the cat was listed, so move it on by the time since then.
    c.ageMonths = d.age != null && c.firstSeen ? Math.round((d.age + Math.max(0, (Date.now() - Date.parse(c.firstSeen)) / 2.63e9)) * 10) / 10 : d.age;
    c.stage = c.ageMonths != null ? stageOf(c.ageMonths) : d.stageHint;
    c.sex = d.sex;
    c.blurb = d.blurb;
    c.notCat = d.notCat;
    c._detail = d;
  });
  return cats.filter((c) => !c.notCat).map(({ notCat, ...c }) => c);
}

async function scrapeBattersea(prev) {
  const base = 'https://www.battersea.org.uk/cats/cat-rehoming-gallery?field_animal_location_value%5B1%5D=1';
  const cats = [];
  const seen = new Set();
  for (let page = 0; page < 15; page++) {
    const { body } = await get(base + (page ? `&page=${page}` : ''));
    const chunks = body.split(/class="[^"]*\bcard-animal\b[^"]*"/).slice(1);
    let added = 0;
    for (const ch of chunks) {
      const href = ch.match(/<a href="([^"]+\/cat-rehoming-gallery\/([^"/?#]+))"/);
      if (!href || seen.has(href[2])) continue;
      seen.add(href[2]);
      const status = clean((ch.match(/class="animal-status">([\s\S]*?)<\/p>/) || [])[1] || '');
      const img = (ch.match(/<img[^>]+src="([^"]+)"/) || [])[1] || null;
      const name = clean((ch.match(/class="card-title">([\s\S]*?)<\/h3>/) || [])[1] || href[2]);
      const breed = clean((ch.match(/class="breed-name">([\s\S]*?)<\/p>/) || [])[1] || '');
      const ageTxt = clean((ch.match(/class="animal-age">([\s\S]*?)<\/p>/) || [])[1] || '');
      const y = ageTxt.match(/(\d+)\s*Years?/i), m = ageTxt.match(/(\d+)\s*Months?/i), w = ageTxt.match(/(\d+)\s*Weeks?/i);
      const ageMonths = y || m || w ? (y ? +y[1] * 12 : 0) + (m ? +m[1] : 0) + (w ? (+w[1] * 12) / 52 : 0) : null;
      cats.push({
        id: `battersea:${href[2]}`, shelterId: 'battersea', name, url: decode(href[1]), img: img && decode(img),
        breed: breed || null, ageMonths, stage: stageOf(ageMonths, [name]),
        reserved: /reserved/i.test(status),
      });
      added++;
    }
    if (!added || !new RegExp(`[?&]page=${page + 1}\\b`).test(body)) break;
    await sleep(400);
  }

  await pool(cats, 3, async (c) => {
    const old = prev.get(c.id);
    let d = old?._detail || null;
    if (!d) {
      const { body } = await get(c.url);
      const t = flat(body);
      const sex = (t.match(/\|\s*Sex\s*\|\s*(Female|Male)\b/i) || [])[1] || null;
      const about = (t.match(/\|\s*More about [^|]{1,60}\|\s*Meet [^|]{1,60}\|\s*([^|]{30,})\|/) || [])[1] || '';
      d = { sex: sex ? sex[0].toUpperCase() : null, blurb: blurb(about.trim()) };
    }
    c.sex = d.sex;
    c.blurb = d.blurb;
    c._detail = d;
  });
  return cats;
}

async function scrapeCatsProtection(prev) {
  const q = 'locationId=140&locationName=' + encodeURIComponent('Blackheath & Deptford') + '&locationNumber=';
  const { body } = await get(`https://www.cats.org.uk/umbraco/surface/BranchCatsSurface/RenderCatsForAdoptionPopup?${q}`);
  const cats = [];
  for (const ch of body.split('baac-popup-list-item-wrapper').slice(1)) {
    const id = (ch.match(/catId=(\d+)/) || [])[1];
    if (!id) continue;
    const img = (ch.match(/<img[^>]+src="([^"]+)"/) || [])[1];
    const title = clean((ch.match(/<h5>([\s\S]*?)<\/h5>/) || [])[1] || '');
    const teaser = clean((ch.match(/<p class="js-fix-aac-height">([\s\S]*?)<\/p>/) || [])[1] || '');
    cats.push({
      id: `cp-blackheath:${id}`, shelterId: 'cp-blackheath', _catId: id,
      name: title.split(/\s+[-–—]\s+/)[0] || title,
      url: 'https://www.cats.org.uk/blackheath#AdoptACat',
      img: img ? new URL(decode(img).replace(/^(\.\.\/)+/, '/'), 'https://www.cats.org.uk').href : null,
      reserved: /reserved/i.test(title),
      _teaser: teaser || (title.includes(' - ') ? title.split(/\s+[-–—]\s+/).slice(1).join(' – ') : ''),
    });
  }
  await pool(cats, 2, async (c) => {
    const old = prev.get(c.id);
    let d = old?._detail || null;
    if (!d) {
      const { body: h } = await get(`https://www.cats.org.uk/umbraco/surface/BranchCatsSurface/RenderCatForAdoptionPopup?${q}&catId=${c._catId}`);
      const t = flat(h);
      const sex = (t.match(/\|\s*Sex\s*\|\s*([MF])\b/i) || [])[1] || null;
      const age = (t.match(/\|\s*Approximate Age\s*\|\s*([^|]+)\|/i) || [])[1] || '';
      const y = age.match(/(\d+)\s*year/i), m = age.match(/(\d+)\s*month/i);
      const breed = (t.match(/\|\s*Breed\s*\|\s*([^|]+)\|/i) || [])[1] || null;
      d = { sex: sex ? sex.toUpperCase() : null, ageMonths: y || m ? (y ? +y[1] * 12 : 0) + (m ? +m[1] : 0) : null, breed: breed && breed.trim() };
    }
    c.sex = d.sex; c.ageMonths = d.ageMonths; c.breed = d.breed;
    c.stage = stageOf(c.ageMonths, [c.name, c._teaser]);
    c.blurb = blurb(c._teaser);
    c._detail = d;
    delete c._catId; delete c._teaser;
  });
  return cats;
}

const SOURCES = [
  { name: 'Celia Hammond', shelters: ['celia-lewisham', 'celia-canning-town'], run: scrapeCelia },
  { name: 'Battersea', shelters: ['battersea'], run: scrapeBattersea },
  { name: 'Cats Protection', shelters: ['cp-blackheath'], run: scrapeCatsProtection, mayBeEmpty: true },
];

/* ---------------------------------------------------------------- main */

async function main() {
  let previous = null;
  try { previous = JSON.parse(await readFile(OUT, 'utf8')); } catch { /* first run */ }
  const prev = new Map((previous?.cats || []).map((c) => [c.id, c]));
  const prevShelters = new Map((previous?.shelters || []).map((s) => [s.id, s]));
  const firstRun = !previous;

  const cats = [];
  const state = {};
  for (const src of SOURCES) {
    console.log(`Reading ${src.name}…`);
    try {
      const found = await src.run(prev);
      if (!found.length && !src.mayBeEmpty) throw new Error('no cats found (page layout may have changed)');
      for (const c of found) {
        const old = prev.get(c.id);
        // Celia Hammond publishes a real "listed on" date; elsewhere it's the first time we saw the cat.
        c.firstSeen = c.firstSeen || (old ? old.firstSeen ?? null : firstRun || !prevShelters.get(c.shelterId)?.lastOk ? null : NOW);
        c.ageText = ageLabel(c.ageMonths);
        cats.push(c);
      }
      for (const id of src.shelters) state[id] = { status: 'ok', lastOk: NOW };
      console.log(`  ${found.length} cats`);
    } catch (e) {
      console.warn(`  FAILED: ${e.message} — keeping previous listings`);
      for (const id of src.shelters) {
        state[id] = { status: 'stale', lastOk: prevShelters.get(id)?.lastOk || null };
        cats.push(...(previous?.cats || []).filter((c) => c.shelterId === id));
      }
    }
  }

  const shelters = SHELTERS.map((s) => ({
    ...s,
    distanceMi: Math.round(miles(ORIGIN, s) * 10) / 10,
    count: cats.filter((c) => c.shelterId === s.id).length,
    kittens: cats.filter((c) => c.shelterId === s.id && c.stage === 'kitten').length,
    ...state[s.id],
  })).sort((a, b) => a.distanceMi - b.distanceMi);

  cats.sort((a, b) => (b.firstSeen || '').localeCompare(a.firstSeen || '') || a.name.localeCompare(b.name));

  const data = { updatedAt: NOW, origin: ORIGIN, shelters, moreLinks: MORE_LINKS, cats };

  // Don't rewrite the file (and trigger a pointless commit) when only the timestamp moved.
  const strip = (d) => JSON.stringify({ ...d, updatedAt: 0, shelters: d.shelters.map((s) => ({ ...s, lastOk: 0 })) });
  const changed = !previous || strip(previous) !== strip(data);
  await mkdir(path.dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(data, null, 1) + '\n');
  console.log(`${cats.length} cats (${cats.filter((c) => c.stage === 'kitten').length} kittens) from ${shelters.length} shelters. ${changed ? 'Listings changed.' : 'No change in listings.'}`);

  // Tell the GitHub workflow whether there is anything worth committing.
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);

  if (shelters.every((s) => s.status !== 'ok')) {
    console.error('Every source failed.');
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
