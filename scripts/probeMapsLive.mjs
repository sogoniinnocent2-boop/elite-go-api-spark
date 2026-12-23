// Local-dev probe of the Elite Go maps proxy against the PUBLIC OpenStreetMap services (EMULATOR_PILOT only).
// Not a production check. Writes raw results to the evidence folder. Requires: API on :3001, Auth emulator :9099.
import fs from 'node:fs'
import path from 'node:path'

const API = process.env.API || 'http://127.0.0.1:3001/api/v1'
const AUTH = 'http://127.0.0.1:9099'
const OUT = process.argv[2] || 'maps_live_probe.json'

async function mint() {
  const email = `maps-probe-${Date.now()}@elitego.test`
  const r = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'PilotPass1!', returnSecureToken: true }),
  })
  const j = await r.json()
  if (!j.idToken) throw new Error('signUp failed ' + JSON.stringify(j))
  return { uid: j.localId, token: j.idToken, email }
}

async function post(token, p, body) {
  const t0 = Date.now()
  const r = await fetch(API + p, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
  const text = await r.text()
  let json; try { json = JSON.parse(text) } catch { json = { raw: text.slice(0, 300) } }
  return { status: r.status, ms: Date.now() - t0, json }
}

const ADDRESSES = [
  '69 Reitz Street, Potchefstroom, North West, South Africa',
  'Adderley Street, Cape Town, Western Cape',
  'Sandton City, Rivonia Road, Sandton, Gauteng',
  'Moses Mabhida Stadium, Durban, KwaZulu-Natal',
  'Union Buildings, Pretoria, Gauteng',
  'Nelson Mandela Bay Stadium, Gqeberha, Eastern Cape',
  'Landdros Mare Street, Polokwane, Limpopo',
  'Nelson Mandela Drive, Rustenburg, North West',
  'Samora Machel Drive, Mbombela, Mpumalanga',
  'Zzzz Nonexistent Qwxv Road 99999, Nowhere',
]

const { uid, token, email } = await mint()
// users doc is required by some middleware; create through the API-agnostic path is not available, so rely on auth only.
const out = { when: new Date().toISOString(), api: API, note: 'public OSM via local proxy; not production', uid, searches: [], reverse: [], routes: [], cache: null }
for (const q of ADDRESSES) {
  const r = await post(token, '/maps/geocode/search', { query: q, countryCodes: 'za' })
  const preds = r.json.predictions || []
  out.searches.push({
    query: q, status: r.status, state: r.json.state, reason: r.json.reason, needsPinConfirmation: r.json.needsPinConfirmation,
    requestedHouseNumber: r.json.requestedHouseNumber, fallback: r.json.fallback, message: r.json.message, count: preds.length,
    first: preds[0] ? { text: preds[0].fullText, lat: preds[0].lat, lng: preds[0].lng, precision: preds[0].precision, houseNumberMatched: preds[0].houseNumberMatched } : null,
    raw: r.status !== 200 ? r.json : undefined,
  })
}
// reverse geocode two known coordinates (Cape Town CBD, Potchefstroom street result)
for (const [lat, lng] of [[-33.9249, 18.4241], [-26.702249, 27.084872]]) {
  const r = await post(token, '/maps/geocode/reverse', { lat, lng })
  out.reverse.push({ lat, lng, status: r.status, address: r.json.address, cached: r.json.cached })
}
// routing between cities (real OSRM) + a straight-line-fallback check is covered by unit tests
for (const [name, o, d] of [
  ['Johannesburg(Sandton)->Pretoria', { latitude: -26.1076, longitude: 28.0567 }, { latitude: -25.7461, longitude: 28.1881 }],
  ['Potchefstroom->Johannesburg', { latitude: -26.702249, longitude: 27.084872 }, { latitude: -26.2041, longitude: 28.0473 }],
]) {
  const r = await post(token, '/maps/route/driving', { origin: o, destination: d })
  out.routes.push({ name, status: r.status, distanceMeters: r.json.distanceMeters, durationSeconds: r.json.durationSeconds, verifiedRoadRoute: r.json.verifiedRoadRoute, isStraightLineFallback: r.json.isStraightLineFallback, isEstimated: r.json.isEstimated, cached: r.json.cached, sourceLabel: r.json.sourceLabel })
}
// caching: repeat the Potchefstroom search and one route
const again = await post(token, '/maps/geocode/search', { query: ADDRESSES[0], countryCodes: 'za' })
const routeAgain = await post(token, '/maps/route/driving', { origin: { latitude: -26.1076, longitude: 28.0567 }, destination: { latitude: -25.7461, longitude: 28.1881 } })
out.cache = { searchCached: again.json.cached, searchMs: again.ms, routeCached: routeAgain.json.cached, routeMs: routeAgain.ms }
// auth required
const noAuth = await fetch(API + '/maps/geocode/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'x' }) })
out.unauthenticatedStatus = noAuth.status
fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, JSON.stringify(out, null, 2))
console.log(JSON.stringify({ searches: out.searches.map((s) => ({ q: s.query.slice(0, 38), st: s.status, state: s.state, reason: s.reason, n: s.count, prec: s.first?.precision, pin: s.needsPinConfirmation })), reverse: out.reverse, routes: out.routes, cache: out.cache, unauth: out.unauthenticatedStatus }, null, 1))
