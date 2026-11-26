// The live map: vehicles as pins shaped and coloured by status, chargers as squares showing free points,
// and a dashed line from a vehicle to the charger an alert sends it to.
// Leaflet is loaded as the global `L` by index.html, before this module runs.
/* global L */

// OpenStreetMap's standard tiles need no key; styles.css darkens them to suit the screen.
const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
/** Where the map starts, Bengaluru, until the first readings arrive. */
const START = { center: [12.9716, 77.5946], zoom: 12 };
const GLYPH = { ok: '●', warning: '▲', critical: '◆', charging: '⚡' };
const SPOKEN = { ok: 'running fine', warning: 'keep an eye on it', critical: 'needs action now', charging: 'charging' };
const ROUTE_COLOUR = { critical: '#f25c05', warning: '#e0a100' };
const PIN_HTML =
  '<span class="pin-body"><span class="pin-glyph" aria-hidden="true"></span><span class="pin-text"></span><span class="pin-charge"></span></span>';
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

/**
 * @param {HTMLElement} element
 * @param {(id: string) => void} onSelect  called when a vehicle pin is clicked, or pressed with Enter or Space
 */
export function createMap(element, onSelect) {
  const map = L.map(element).setView(START.center, START.zoom);
  L.tileLayer(TILES, { attribution: ATTRIBUTION, maxZoom: 19 }).addTo(map);
  const chargerLayer = L.layerGroup().addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  /** @type {Map<string, L.Marker>} */
  const pins = new Map();
  let fitted = false;

  /** @param {string} id */
  function addPin(id, lat, lon) {
    const marker = L.marker([lat, lon], {
      icon: L.divIcon({ className: 'pin', html: PIN_HTML, iconSize: [0, 0] }),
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
      for (const charger of chargers) {
        if (!Number.isFinite(charger.lat) || !Number.isFinite(charger.lon)) continue;
        const label = `Charger ${charger.name}: ${charger.free} of ${charger.total} points free, ${charger.kw} kW`;
        const marker = L.marker([charger.lat, charger.lon], {
          icon: L.divIcon({ className: 'pin charger', html: PIN_HTML, iconSize: [0, 0] }),
          keyboard: false,
          title: label,
          zIndexOffset: -1000, // vehicles stay on top, e.g. one parked at a charger
        }).addTo(chargerLayer);
        const pin = marker.getElement();
        pin.classList.toggle('is-full', charger.free === 0);
        pin.setAttribute('role', 'img');
        pin.setAttribute('aria-label', label);
        pin.querySelector('.pin-glyph').textContent = '⚡';
        pin.querySelector('.pin-text').textContent = `${charger.free}/${charger.total}`;
        pin.querySelector('.pin-charge').remove();
      }
    },

    /**
     * Moves every pin to its latest reading and redraws the suggested routes.
     * @param {{ id: string, lat: number, lon: number, status: string, socPct: number }[]} vehicles
     * @param {{ severity: string, from: { lat: number, lon: number }, to: { lat: number, lon: number } }[]} routes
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
        pin.classList.toggle('is-selected', vehicle.id === selectedId);
        pin.querySelector('.pin-glyph').textContent = GLYPH[vehicle.status] ?? GLYPH.ok;
        pin.querySelector('.pin-text').textContent = vehicle.id;
        pin.querySelector('.pin-charge').textContent = charge;
        pin.setAttribute('aria-label', `${vehicle.id}, ${SPOKEN[vehicle.status] ?? vehicle.status}, ${charge} charge`);
      }
      routeLayer.clearLayers();
      for (const route of routes) {
        L.polyline(
          [
            [route.from.lat, route.from.lon],
            [route.to.lat, route.to.lon],
          ],
          { color: ROUTE_COLOUR[route.severity] ?? ROUTE_COLOUR.warning, weight: 3, dashArray: '6 8', interactive: false },
        ).addTo(routeLayer);
      }
    },

    /**
     * Zooms to show every vehicle and charger, once, when the first readings arrive.
     * @param {{ lat: number, lon: number }[]} places
     */
    fitOnce(places) {
      const points = places.filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon)).map((p) => [p.lat, p.lon]);
      if (fitted || points.length === 0) return;
      map.fitBounds(L.latLngBounds(points), { padding: [40, 40] });
      fitted = true;
    },

    /**
     * Pans just enough to bring a vehicle into view, clear of the `coveredRight` pixels along the map's
     * right edge, where the detail panel floats on wide screens.
     * @param {string} id
     * @param {number} coveredRight
     */
    show(id, coveredRight) {
      const marker = pins.get(id);
      if (!marker) return;
      map.panInside(marker.getLatLng(), {
        paddingTopLeft: [40, 40],
        paddingBottomRight: [coveredRight + 40, 40],
        animate: !reducedMotion.matches,
      });
    },
  };
}
