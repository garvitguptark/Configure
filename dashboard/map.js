// The live map: vehicles as pins coloured and shaped by status, chargers as dark chips showing free points
// and power, and a dashed line from a vehicle to the charger an alert sends it to. That charger also shows
// its name. Leaflet is loaded as the global `L` by index.html, before this module runs.
/* global L */

// OpenStreetMap's standard tiles need no key; styles.css turns them dark.
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
/** Where the map starts, Bengaluru, until the first readings arrive. */
const START = { center: [12.9716, 77.5946], zoom: 12 };
const GLYPH = { ok: '●', warning: '▲', critical: '◆', charging: '⚡︎' };
const SPOKEN = { ok: 'running fine', warning: 'keep an eye on it', critical: 'needs action now', charging: 'charging' };
const VEHICLE_HTML =
  '<span class="pin-body"><span class="pin-glyph" aria-hidden="true"></span><span class="pin-text"></span><span class="pin-charge"></span><span class="pin-age"></span></span>';
const CHARGER_HTML =
  '<span class="pin-body"><span class="pin-name"></span><span><span aria-hidden="true">⚡︎</span> <b class="pin-free"></b> <span class="pin-kw"></span></span></span>';
/** Room kept clear at the top of the map for the key that floats over it. */
const KEY_ROOM = 90;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/**
 * @param {HTMLElement} element
 * @param {(id: string) => void} onSelect  called when a vehicle pin is clicked, or pressed with Enter or Space
 */
export function createMap(element, onSelect) {
  const map = L.map(element, { zoomControl: false }).setView(START.center, START.zoom);
  L.control.zoom({ position: 'bottomright' }).addTo(map);
  L.tileLayer(TILES, { attribution: ATTRIBUTION, maxZoom: 19 }).addTo(map);
  const chargerLayer = L.layerGroup().addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  /** @type {Map<string, L.Marker>} */
  const pins = new Map();
  /** @type {Map<string, { marker: L.Marker, name: string }>} */
  const chargerPins = new Map();
  let fitted = false;

  /** @param {string} id */
  function addPin(id, lat, lon) {
    const marker = L.marker([lat, lon], {
      icon: L.divIcon({ className: 'pin', html: VEHICLE_HTML, iconSize: [0, 0] }),
      keyboard: true,
      riseOnHover: true,
    }).addTo(map);
    marker.on('click', () => onSelect(id));
    // Leaflet makes the pin focusable but only opens popups from the keyboard, so handle Enter and Space here.
    marker.getElement().addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      onSelect(id);
    });
    pins.set(id, marker);
    return marker;
  }

  return {
    /** @param {{ id: string, name: string, lat: number, lon: number, kw: number, free: number, total: number }[]} chargers */
    setChargers(chargers) {
      chargerLayer.clearLayers();
      chargerPins.clear();
      for (const charger of chargers) {
        if (!Number.isFinite(charger.lat) || !Number.isFinite(charger.lon)) continue;
        const label = `Charger ${charger.name}: ${charger.free} of ${charger.total} points free, ${charger.kw} kW`;
        const marker = L.marker([charger.lat, charger.lon], {
          icon: L.divIcon({ className: 'pin charger', html: CHARGER_HTML, iconSize: [0, 0] }),
          keyboard: false,
          title: label,
          zIndexOffset: -1000, // vehicles stay on top, e.g. one parked at a charger
        }).addTo(chargerLayer);
        const pin = marker.getElement();
        pin.classList.toggle('is-full', charger.free === 0);
        pin.setAttribute('role', 'img');
        pin.setAttribute('aria-label', label);
        pin.querySelector('.pin-free').textContent = `${charger.free}/${charger.total}`;
        pin.querySelector('.pin-kw').textContent = `${charger.kw} kW`;
        chargerPins.set(charger.id, { marker, name: charger.name });
      }
    },

    /**
     * Moves every pin to its latest reading, marks silent vehicles, and redraws the suggested routes.
     * @param {{ id: string, lat: number, lon: number, status: string, socPct: number, stale: boolean, age: string }[]} vehicles
     * @param {{ severity: string, chargerId: string, from: { lat: number, lon: number }, to: { lat: number, lon: number } }[]} routes
     * @param {string | null} selectedId
     */
    update(vehicles, routes, selectedId) {
      for (const vehicle of vehicles) {
        if (!Number.isFinite(vehicle.lat) || !Number.isFinite(vehicle.lon)) continue;
        const marker = pins.get(vehicle.id) ?? addPin(vehicle.id, vehicle.lat, vehicle.lon);
        marker.setLatLng([vehicle.lat, vehicle.lon]);
        marker.setZIndexOffset(vehicle.id === selectedId ? 1000 : vehicle.status === 'critical' ? 500 : 0);
        const pin = marker.getElement();
        const charge = Number.isFinite(vehicle.socPct) ? `${Math.round(vehicle.socPct)}%` : '';
        pin.dataset.status = vehicle.status;
        pin.toggleAttribute('data-stale', vehicle.stale);
        pin.classList.toggle('is-selected', vehicle.id === selectedId);
        pin.querySelector('.pin-glyph').textContent = vehicle.stale ? '◌' : (GLYPH[vehicle.status] ?? GLYPH.ok);
        pin.querySelector('.pin-text').textContent = vehicle.id;
        pin.querySelector('.pin-charge').textContent = charge;
        pin.querySelector('.pin-age').textContent = vehicle.stale ? vehicle.age : '';
        const state = vehicle.stale ? `no reading for ${vehicle.age}` : (SPOKEN[vehicle.status] ?? vehicle.status);
        pin.setAttribute('aria-label', `${vehicle.id}, ${state}, ${charge} charge`);
      }

      routeLayer.clearLayers();
      const suggested = new Set();
      for (const route of routes) {
        suggested.add(route.chargerId);
        L.polyline(
          [
            [route.from.lat, route.from.lon],
            [route.to.lat, route.to.lon],
          ],
          {
            className: route.severity === 'warning' ? 'route route-warning' : 'route',
            weight: 3,
            dashArray: '7 8',
            interactive: false,
          },
        ).addTo(routeLayer);
      }
      for (const [id, { marker, name }] of chargerPins) {
        const pin = marker.getElement();
        if (!pin) continue;
        pin.classList.toggle('is-suggested', suggested.has(id));
        pin.querySelector('.pin-name').textContent = suggested.has(id) ? name : '';
      }
    },

    /**
     * Zooms to show every vehicle and charger, once, when the first readings arrive.
     * @param {{ lat: number, lon: number }[]} places
     */
    fitOnce(places) {
      const points = places.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon)).map((p) => [p.lat, p.lon]);
      if (fitted || points.length === 0) return;
      map.fitBounds(L.latLngBounds(points), { paddingTopLeft: [40, KEY_ROOM], paddingBottomRight: [40, 40] });
      fitted = true;
    },

    /**
     * Pans just enough to bring a vehicle into view, clear of the key at the top and of `coveredBottom`
     * pixels at the bottom, where the vehicle sheet slides up.
     * @param {string} id
     * @param {number} coveredBottom
     */
    show(id, coveredBottom) {
      const marker = pins.get(id);
      if (!marker) return;
      map.panInside(marker.getLatLng(), {
        paddingTopLeft: [40, KEY_ROOM],
        paddingBottomRight: [40, coveredBottom + 40],
        animate: !reducedMotion.matches,
      });
    },
  };
}
