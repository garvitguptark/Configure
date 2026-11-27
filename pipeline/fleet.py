"""The fleet and the chargers: one made-up delivery fleet in Bengaluru, shared by every stage."""
import math

CHARGERS = [
    {'id': 'CH-IND', 'name': 'Indiranagar 100 Ft Road', 'lat': 12.9719, 'lon': 77.6412, 'kw': 60, 'free': 2, 'total': 4},
    {'id': 'CH-KOR', 'name': 'Koramangala 5th Block', 'lat': 12.9345, 'lon': 77.619, 'kw': 30, 'free': 1, 'total': 2},
    {'id': 'CH-HSR', 'name': 'HSR Layout Sector 2', 'lat': 12.9121, 'lon': 77.6446, 'kw': 60, 'free': 3, 'total': 4},
    {'id': 'CH-WHF', 'name': 'Whitefield ITPL', 'lat': 12.9857, 'lon': 77.7366, 'kw': 120, 'free': 4, 'total': 6},
    {'id': 'CH-ECY', 'name': 'Electronic City Phase 1', 'lat': 12.8458, 'lon': 77.6603, 'kw': 60, 'free': 0, 'total': 4},
    {'id': 'CH-HBL', 'name': 'Hebbal', 'lat': 13.0358, 'lon': 77.597, 'kw': 30, 'free': 2, 'total': 2},
]

# Registration details the vehicles don't send themselves; the clean stage adds them.
# Plates follow the Karnataka format and are made up. km_per_pct: range for each % of charge.
VEHICLES = {
    'EV-01': {'plate': 'KA 01 AH 3317', 'km_per_pct': 1.5},
    'EV-02': {'plate': 'KA 51 AD 0982', 'km_per_pct': 1.5},
    'EV-03': {'plate': 'KA 03 AE 2140', 'km_per_pct': 1.5},
    'EV-04': {'plate': 'KA 51 AF 7735', 'km_per_pct': 1.5},
    'EV-05': {'plate': 'KA 50 AC 4410', 'km_per_pct': 1.5},
    'EV-06': {'plate': 'KA 05 AK 1206', 'km_per_pct': 1.5},
    'EV-07': {'plate': 'KA 03 AJ 5528', 'km_per_pct': 1.5},
    'EV-08': {'plate': 'KA 53 AB 6604', 'km_per_pct': 1.5},
}

# Roads are longer than a straight line; this turns straight-line km into road km.
ROAD_FACTOR = 1.3
# Average city speed for "about N min" estimates.
CITY_KMH = 22


def distance_km(lat1, lon1, lat2, lon2):
    """Straight-line distance; close enough at city scale."""
    dx = (lon2 - lon1) * 111.32 * math.cos(math.radians(lat1))
    dy = (lat2 - lat1) * 110.57
    return math.hypot(dx, dy)


def chargers_by_road_km(lat, lon, free_only=True):
    """Chargers sorted by estimated road distance from a point, as (road_km, charger)."""
    found = [(distance_km(lat, lon, c['lat'], c['lon']) * ROAD_FACTOR, c)
             for c in CHARGERS if c['free'] > 0 or not free_only]
    return sorted(found, key=lambda pair: pair[0])


def minutes_at_city_speed(km):
    return max(1, round(km / CITY_KMH * 60))
