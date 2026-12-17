// Länder-Frühstück: Button-Klick -> nächstes Land (alphabetisch) in der DB abhaken
// -> Frühstücksrezept dazu aus TheMealDB holen (oder Such-Link als Fallback).
const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');

const PORT = process.env.PORT || 3000;
const MEALDB = 'https://www.themealdb.com/api/json/v1/1';

// 193 UN-Mitglieder + Vatikan + Palästina (ISO-3166-Alpha-2)
const CODES = (
  'AF AL DZ AD AO AG AR AM AU AT AZ BS BH BD BB BY BE BZ BJ BT BO BA BW BR BN BG BF BI ' +
  'CV KH CM CA CF TD CL CN CO KM CG CD CR CI HR CU CY CZ DK DJ DM DO EC EG SV GQ ER EE SZ ET ' +
  'FJ FI FR GA GM GE DE GH GR GD GT GN GW GY HT HN HU IS IN ID IR IQ IE IL IT JM JP JO ' +
  'KZ KE KI KW KG LA LV LB LS LR LY LI LT LU MG MW MY MV ML MT MH MR MU MX FM MD MC MN ME MA MZ MM ' +
  'NA NR NP NL NZ NI NE NG KP MK NO OM PK PW PS PA PG PY PE PH PL PT QA RO RU RW ' +
  'KN LC VC WS SM ST SA SN RS SC SL SG SK SI SB SO ZA KR SS ES LK SD SR SE CH SY ' +
  'TJ TZ TH TL TG TO TT TN TR TM TV UG UA AE GB US UY UZ VU VA VE VN YE ZM ZW'
).split(/\s+/);

// TheMealDB kennt nur ~35 "Areas" (Küchen). Alle anderen Länder bekommen den Link-Fallback.
const AREAS = {
  US: 'American', GB: 'British', CA: 'Canadian', CN: 'Chinese', HR: 'Croatian', NL: 'Dutch',
  EG: 'Egyptian', PH: 'Filipino', FR: 'French', GR: 'Greek', IN: 'Indian', IE: 'Irish',
  IT: 'Italian', JM: 'Jamaican', JP: 'Japanese', KE: 'Kenyan', MY: 'Malaysian', MX: 'Mexican',
  MA: 'Moroccan', PL: 'Polish', PT: 'Portuguese', RU: 'Russian', ES: 'Spanish', TH: 'Thai',
  TN: 'Tunisian', TR: 'Turkish', UA: 'Ukrainian', UY: 'Uruguayan', VN: 'Vietnamese',
  DZ: 'Algerian', AR: 'Argentinian', AU: 'Australian', NO: 'Norwegian', SA: 'Saudi Arabian',
  SK: 'Slovakian', SY: 'Syrian',
};

// ---------- DB ----------
const db = new Database(path.join(__dirname, 'countries.db'));
db.exec(`
  CREATE TABLE IF NOT EXISTS countries (
    code       TEXT PRIMARY KEY,
    name_en    TEXT NOT NULL,
    name_de    TEXT NOT NULL,
    sort_order INTEGER NOT NULL,
    checked_at TEXT
  )
`);

function seed() {
  const en = new Intl.DisplayNames(['en'], { type: 'region' });
  const de = new Intl.DisplayNames(['de'], { type: 'region' });
  // Alphabetisch nach englischem Namen; localeCompare sortiert Akzente (Côte d'Ivoire, São Tomé) korrekt ein
  const sorted = CODES.map((code) => ({ code, en: en.of(code), de: de.of(code) }))
    .sort((a, b) => a.en.localeCompare(b.en, 'en'));
  const ins = db.prepare(`
    INSERT INTO countries (code, name_en, name_de, sort_order) VALUES (?, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET name_en = excluded.name_en,
                                    name_de = excluded.name_de,
                                    sort_order = excluded.sort_order
  `);
  db.transaction(() => sorted.forEach((c, i) => ins.run(c.code, c.en, c.de, i + 1)))();
}
seed();

const takeNext = db.transaction(() => {
  const row = db.prepare(
    'SELECT * FROM countries WHERE checked_at IS NULL ORDER BY sort_order LIMIT 1'
  ).get();
  if (row) db.prepare('UPDATE countries SET checked_at = ? WHERE code = ?')
    .run(new Date().toISOString(), row.code);
  return row;
});

function progress() {
  const { total, done } = db.prepare(
    'SELECT COUNT(*) AS total, COUNT(checked_at) AS done FROM countries'
  ).get();
  return { total, done, remaining: total - done };
}

// ---------- Rezept-API ----------
async function getJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} bei ${url}`);
  return r.json();
}

let breakfastIdsCache = null;
async function breakfastIds() {
  if (!breakfastIdsCache) {
    const d = await getJson(`${MEALDB}/filter.php?c=Breakfast`);
    breakfastIdsCache = new Set((d.meals || []).map((m) => m.idMeal));
  }
  return breakfastIdsCache;
}

// Frühstücksgerichte (Kategorie "Breakfast") ∩ Gerichte der Küche des Landes
async function findBreakfast(code) {
  const area = AREAS[code];
  if (!area) return null;
  const [bf, byArea] = await Promise.all([
    breakfastIds(),
    getJson(`${MEALDB}/filter.php?a=${encodeURIComponent(area)}`),
  ]);
  const hits = (byArea.meals || []).filter((m) => bf.has(m.idMeal));
  if (!hits.length) return null;
  const pick = hits[Math.floor(Math.random() * hits.length)];
  const meal = ((await getJson(`${MEALDB}/lookup.php?i=${pick.idMeal}`)).meals || [])[0];
  if (!meal) return null;
  return {
    title: meal.strMeal,
    image: meal.strMealThumb,
    url: `https://www.themealdb.com/meal/${meal.idMeal}`,
    instructions: (meal.strInstructions || '').slice(0, 700),
  };
}

const searchLink = (c) =>
  'https://www.google.com/search?q=' + encodeURIComponent(`traditionelles Frühstück ${c.name_de} Rezept`);

// ---------- Server ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', (req, res) => res.json(progress()));

app.post('/api/next', async (req, res) => {
  const country = takeNext();
  if (!country) return res.json({ finished: true, ...progress() });

  let recipe = null;
  try {
    recipe = await findBreakfast(country.code);
  } catch (err) {
    console.error('Rezept-API-Fehler:', err.message); // Land bleibt abgehakt, Link-Fallback greift
  }
  res.json({
    finished: false,
    country: { code: country.code, name_de: country.name_de, name_en: country.name_en },
    recipe,
    link: recipe ? null : searchLink(country),
    ...progress(),
  });
});

app.post('/api/reset', (req, res) => {
  db.prepare('UPDATE countries SET checked_at = NULL').run();
  res.json(progress());
});

app.listen(PORT, () => console.log(`Läuft auf http://localhost:${PORT}`));
