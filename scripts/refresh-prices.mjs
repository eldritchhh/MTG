// Aggiorna ogni notte i prezzi già salvati (tabella card_prices) da Scryfall, come fa l'app:
// prezzo Cardmarket più basso tra le edizioni cartacee. Così all'apertura di "Carte" i valori sono già freschi,
// e il database ha attività ogni giorno (Supabase gratuito mette in pausa i progetti fermi da 7 giorni).
// Uso (workflow prices.yml): SUPABASE_URL=… SUPABASE_SECRET_KEY=… node scripts/refresh-prices.mjs
// Prova senza database: node scripts/refresh-prices.mjs --dry "Sol Ring" "Rhystic Study"
const DRY = process.argv[2] === '--dry'
const URL_ = process.env.SUPABASE_URL
const KEY = process.env.SUPABASE_SECRET_KEY
const STALE_H = 20 // riaggiorna i prezzi più vecchi di 20 ore
const MAX = 1500 // al massimo per notte (~13 minuti a 2 richieste al secondo)
const GAP = 550 // Scryfall chiede al massimo 10 richieste al secondo; noi stiamo larghi
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const scryfallHeaders = { Accept: 'application/json', 'User-Agent': 'MTGUtils-prices/1.0' }

// stessa ricerca dell'app (src/lib/prices.ts): null se Scryfall non ha un prezzo in euro
async function fetchPrice(en) {
  const q = `!"${en.replace(/"/g, '')}" game:paper`
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(`https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=eur&dir=asc`, { headers: scryfallHeaders })
    if (r.status === 404) return null
    if (r.status === 429) {
      await sleep(5000 * (attempt + 1)) // troppe richieste: aspetto e riprovo
      continue
    }
    if (!r.ok) throw new Error(`Scryfall ${r.status}`)
    const j = await r.json()
    const eur = j.data.map((c) => Number(c.prices?.eur)).filter((x) => x > 0)
    return eur.length ? Math.round(Math.min(...eur) * 100) : null
  }
  throw new Error('Scryfall: troppe richieste')
}

if (DRY) {
  for (const n of process.argv.slice(3)) {
    console.log(n, '→', await fetchPrice(n.toLowerCase()))
    await sleep(GAP)
  }
  process.exit(0)
}

if (!URL_ || !KEY) {
  console.error('Mancano SUPABASE_URL o SUPABASE_SECRET_KEY (secret dell\'environment test-env)')
  process.exit(1)
}
const db = (path, init = {}) =>
  fetch(`${URL_}/rest/v1/${path}`, { ...init, headers: { apikey: KEY, 'Content-Type': 'application/json', ...(init.headers ?? {}) } })

const before = new Date(Date.now() - STALE_H * 3600 * 1000).toISOString()
const r = await db(`card_prices?select=name&fetched_at=lt.${encodeURIComponent(before)}&order=fetched_at.asc&limit=${MAX}`)
if (!r.ok) {
  console.error('Lettura dei prezzi non riuscita:', r.status, await r.text())
  process.exit(1)
}
const names = (await r.json()).map((x) => x.name)
console.log(`${names.length} prezzi da aggiornare`)

const rows = []
let failed = 0
for (const name of names) {
  try {
    rows.push({ name, eur_cents: await fetchPrice(name), fetched_at: new Date().toISOString() })
  } catch (e) {
    failed++
    console.warn(`${name}: ${e.message}`)
    if (failed >= 10) break // Scryfall non risponde: riprovo domani
  }
  await sleep(GAP)
}

// salvataggio a blocchi (inserisce o aggiorna per nome)
for (let i = 0; i < rows.length; i += 200) {
  const w = await db('card_prices?on_conflict=name', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify(rows.slice(i, i + 200)),
  })
  if (!w.ok) {
    console.error('Salvataggio non riuscito:', w.status, await w.text())
    process.exit(1)
  }
}
console.log(`Aggiornati ${rows.length} prezzi${failed ? `, ${failed} non riusciti` : ''}`)
