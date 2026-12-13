// Map loader shared by the discovery page and the panel's location picker.
// Provider comes from /api/map-config: OpenStreetMap tiles via Leaflet (no key) or Neshan's Leaflet SDK (key required).
// Pages must work without the map: loadMap() rejects if the SDK cannot be fetched (offline, filtered CDN), and callers fall back to the list.
import { api } from '/assets/shared.js';

const LEAFLET = {
  css: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', cssSri: 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=',
  js: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js', jsSri: 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=',
};
export const DEFAULT_CENTER = [35.6997, 51.338]; // Tehran

function add(tag, attrs) {
  return new Promise((ok, fail) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) if (v) e.setAttribute(k, v);
    e.onload = ok; e.onerror = () => fail(new Error('map_unavailable'));
    document.head.append(e);
  });
}
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, f) => setTimeout(() => f(new Error('map_unavailable')), ms))]);

let ready;
/** Resolves to { L, provider, create(el, {center, zoom}) }. Cached: the SDK is loaded once per page. */
export function loadMap() {
  return ready ||= (async () => {
    const cfg = await api('/api/map-config').catch(() => ({ provider: 'osm' }));
    let neshan = cfg.provider === 'neshan';
    const fetchSdk = src => withTimeout(Promise.all([
      add('link', { rel: 'stylesheet', href: src.css, integrity: src.cssSri, crossorigin: src.cssSri && 'anonymous' }),
      add('script', { src: src.js, integrity: src.jsSri, crossorigin: src.jsSri && 'anonymous' }),
    ]), 12000);
    if (neshan) {
      // If Neshan's SDK can't be fetched, fall back to OpenStreetMap rather than losing the map.
      try { await fetchSdk({ css: cfg.css, js: cfg.js }); if (!window.L) throw new Error('map_unavailable'); }
      catch { console.warn('Neshan SDK unavailable; falling back to OpenStreetMap'); neshan = false; await fetchSdk(LEAFLET); }
    } else await fetchSdk(LEAFLET);
    const L = window.L;
    if (!L) throw new Error('map_unavailable');
    const create = (el, { center = DEFAULT_CENTER, zoom = 12 } = {}) => {
      if (neshan) return new L.Map(el, { key: cfg.key, maptype: cfg.maptype, poi: false, traffic: false, center, zoom });
      const map = L.map(el, { center, zoom });
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
      return map;
    };
    return { L, provider: neshan ? 'neshan' : 'osm', create };
  })().catch(e => { ready = null; throw e; });
}

/** A marker whose look is a DOM node we build ourselves (no HTML strings => no XSS; works on old Leaflet too). */
export function nodeMarker(L, latlng, node, opts = {}) {
  const m = L.marker(latlng, { icon: L.divIcon({ className: 'nm', html: '', iconSize: null }), ...opts });
  m.on('add', () => { const el = m.getElement(); if (el && !el.contains(node)) el.append(node); });
  return m;
}

/** Browser geolocation as a promise of [lat, lng]. */
export const locate = () => new Promise((ok, fail) => {
  if (!navigator.geolocation) return fail(new Error('no_geo'));
  navigator.geolocation.getCurrentPosition(p => ok([p.coords.latitude, p.coords.longitude]), fail, { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 });
});
