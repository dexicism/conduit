import type { EngineServices } from "../types";
import { StepError } from "../types";
import { toText } from "../values";

type Json = Record<string, unknown>;

/**
 * Places from map links, shared WhatsApp locations, coordinates or a name:
 * gives back the coordinates, the address (area, sector, city, PIN) and a map
 * link. Uses OpenStreetMap's free geocoder (Nominatim): no key needed, about
 * one lookup a second, so results are kept for a while.
 */

const NOMINATIM = "https://nominatim.openstreetmap.org";
const UA = "Conduit/1.0 (self-hosted business automation)";
const SHORT_LINK = /^https?:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs|maps\.google\.[a-z.]+\/\?|www\.google\.[a-z.]+\/maps|google\.[a-z.]+\/maps|maps\.google\.[a-z.]+)/i;

export interface Place {
  latitude: number;
  longitude: number;
  address: string;
  area: string | null;
  sector: string | null;
  city: string | null;
  state: string | null;
  pincode: string | null;
  mapLink: string;
}

// ---------------------------------------------------------------- parsing

/** Coordinates written in a link or text: @28.4,77.0 · !3d28.4!4d77.0 · q=28.4,77.0 · "28.4, 77.0". */
export function coordinatesIn(text: string): { lat: number; lng: number } | null {
  const pats = [
    /!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/,
    /@(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/,
    /[?&](?:q|query|ll|center|destination|daddr|sll)=(-?\d{1,2}\.\d+)(?:,|%2C)\s*\+?(-?\d{1,3}\.\d+)/i,
    /(?:^|[\s(:])(-?\d{1,2}\.\d{3,})\s*,\s*(-?\d{1,3}\.\d{3,})(?=$|[\s)])/,
  ];
  for (const p of pats) {
    const m = p.exec(text);
    if (m) {
      const lat = Number(m[1]);
      const lng = Number(m[2]);
      if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)) return { lat, lng };
    }
  }
  return null;
}

/** A place name or address inside a map link: /place/Name/ or ?q=Some+Address. */
export function placeTextIn(link: string): string | null {
  try {
    const u = new URL(link);
    const place = /\/maps\/place\/([^/@]+)/.exec(u.pathname)?.[1];
    if (place) return decodeURIComponent(place.replace(/\+/g, " ")).trim() || null;
    for (const k of ["q", "query", "destination", "daddr"]) {
      const v = u.searchParams.get(k);
      if (v && !coordinatesIn(`q=${v}`)) return v.trim() || null;
    }
  } catch {
    // not a URL
  }
  return null;
}

/** "Sector 70", "sec-70", "Sector 110A" → "Sector 70" / "Sector 110A". */
export function sectorIn(text: string): string | null {
  const m = /\bsec(?:tor)?\s*[-.]?\s*(\d{1,3}[a-z]?)\b/i.exec(text);
  return m ? `Sector ${m[1]!.toUpperCase()}` : null;
}

// ---------------------------------------------------------------- geocoder

let lastCall = 0;
let queue: Promise<unknown> = Promise.resolve();
const cache = new Map<string, unknown>();
const nearBoxes = new Map<string, string | null>();

// When the free service says we asked too much (429, 509, 629 or 403), nothing more is sent to it for an hour:
// asking again while blocked only makes the block longer.
let blockedUntil = 0;
const SLOW_DOWN = "The free map service has asked us to slow down for a while. Try again in an hour.";

/** One request at a time, a little over a second apart (Nominatim's rule). */
function nominatim(services: EngineServices, path: string): Promise<unknown> {
  const hit = cache.get(path);
  if (hit !== undefined) return Promise.resolve(hit);
  if (Date.now() < blockedUntil) return Promise.reject(new StepError(SLOW_DOWN));
  const run = async () => {
    if (Date.now() < blockedUntil) throw new StepError(SLOW_DOWN);
    const wait = lastCall + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    const res = await services.http({ method: "GET", url: `${NOMINATIM}${path}`, headers: { "user-agent": UA, "accept-language": "en" }, timeoutMs: 20_000 });
    if ([403, 429, 509, 629].includes(res.status)) {
      blockedUntil = Date.now() + 3_600_000;
      throw new StepError(SLOW_DOWN);
    }
    if (res.status >= 400) throw new StepError(`The map service answered ${res.status}`);
    const body = typeof res.body === "string" ? JSON.parse(res.body) : res.body;
    cache.set(path, body);
    if (cache.size > 1000) cache.delete(cache.keys().next().value!);
    return body;
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p;
}

interface NominatimHit {
  lat: string;
  lon: string;
  display_name: string;
  boundingbox?: string[];
  address?: Record<string, string>;
}

function toPlace(h: NominatimHit): Place {
  const a = h.address ?? {};
  const lat = Number(h.lat);
  const lng = Number(h.lon);
  const area = a.suburb ?? a.neighbourhood ?? a.quarter ?? a.residential ?? a.city_district ?? a.village ?? null;
  return {
    latitude: lat,
    longitude: lng,
    address: h.display_name,
    area,
    sector: sectorIn(h.display_name),
    city: a.city ?? a.town ?? a.state_district ?? a.county ?? null,
    state: a.state ?? null,
    pincode: a.postcode ?? null,
    mapLink: `https://maps.google.com/?q=${lat},${lng}`,
  };
}

/** A box around the usual area (e.g. "Gurugram, Haryana", widened ~40 km) so searches land there first. */
async function viewbox(services: EngineServices, near: string): Promise<string | null> {
  if (!near) return null;
  if (nearBoxes.has(near)) return nearBoxes.get(near)!;
  const hits = (await nominatim(services, `/search?format=jsonv2&limit=1&q=${encodeURIComponent(near)}`)) as NominatimHit[];
  const b = hits[0]?.boundingbox?.map(Number);
  const box = b && b.length === 4 ? [b[2]! - 0.4, b[1]! + 0.4, b[3]! + 0.4, b[0]! - 0.4].map((n) => n.toFixed(4)).join(",") : null;
  nearBoxes.set(near, box);
  nearCentres.set(near, b && b.length === 4 ? { lat: (b[0]! + b[1]!) / 2, lng: (b[2]! + b[3]!) / 2 } : null);
  return box;
}

/**
 * Strict: only hits a check accepts, and the search across all of India only when the text names a town
 * (a bare "Flamingo" or "Central Park" found 1,500 km away is worse than nothing).
 */
async function searchIn(services: EngineServices, q: string, box: string | null, strict?: { accept: (h: NominatimHit) => boolean; anywhere: boolean }): Promise<NominatimHit[]> {
  const base = `/search?format=jsonv2&addressdetails=1&limit=5&countrycodes=in&q=${encodeURIComponent(q)}`;
  const ok = (hits: NominatimHit[]) => (strict ? hits.filter(strict.accept) : hits);
  if (box) {
    const inside = ok((await nominatim(services, `${base}&viewbox=${box}&bounded=1`)) as NominatimHit[]);
    if (inside.length) return inside;
  }
  if (strict && !strict.anywhere) return [];
  return ok((await nominatim(services, base)) as NominatimHit[]);
}

/** Towns and cities around the usual area, as written in addresses; each with the names a map may use for it. */
const TOWNS: Array<[RegExp, string[]]> = [
  [/\bgreater\s+noida\b/i, ["greater noida"]],
  [/\b(gurugram|gurgaon|gurgram|gueugram)\b/i, ["gurugram", "gurgaon"]],
  [/\bnew\s+delhi\b|\bdelhi\b/i, ["delhi"]],
  [/\bnoida\b/i, ["noida"]],
  ...["sohna", "manesar", "faridabad", "ghaziabad", "bhiwadi", "panipat", "tauru", "rewari", "jhajjar", "palwal", "sonipat", "rohtak", "dharuhera", "pataudi", "bahadurgarh", "alwar", "jaipur", "chandigarh"].map(
    (t): [RegExp, string[]] => [new RegExp(`\\b${t}\\b`, "i"), [t]],
  ),
];

/** The towns a text names (their map names), longest first ("Greater Noida" isn't "Noida"). */
export function townsIn(text: string): string[][] {
  const out: string[][] = [];
  let rest = text;
  for (const [re, names] of TOWNS) {
    if (re.test(rest)) {
      out.push(names);
      rest = rest.replace(new RegExp(re.source, "gi"), " ");
    }
  }
  return out;
}

const nearCentres = new Map<string, { lat: number; lng: number } | null>();
const FAR_KM = 150;

/**
 * Finds a place by name or address. A sector in the text must match: "BPTP Sector 70"
 * that only finds something in Sector 57 falls back to Sector 70 itself (precision "area").
 * Strict (for leads' addresses, looked up without anyone to check): a text with no sector, town or PIN isn't looked up;
 * a hit must be in a town the text names (when it names one) and within 150 km of the usual area.
 */
export async function findPlace(services: EngineServices, text: string, near: string, strictMode = false): Promise<{ place: Place; precision: "exact" | "area"; alternatives: Place[] } | null> {
  const sector = sectorIn(text);
  const towns = townsIn(text);
  if (strictMode && !sector && !towns.length && !/\b\d{6}\b/.test(text)) return null;
  const box = await viewbox(services, near);
  const okSector = (h: NominatimHit) => !sector || new RegExp(`\\b${sector.replace(/\s+/, "\\s*")}\\b`, "i").test(h.display_name);
  const centre = strictMode && near ? (nearCentres.get(near) ?? null) : null;
  const strict = strictMode
    ? {
        anywhere: towns.length > 0,
        accept: (h: NominatimHit) => {
          // The town must be where the place is, not in its name: "Panipat Chowk, Central, Delhi" isn't in Panipat.
          const [name = "", ...rest] = h.display_name.toLowerCase().split(",").map((x) => x.trim());
          const where = rest.join(", ");
          if (towns.length && !towns.some((names) => names.some((n) => name === n || where.includes(n)))) return false;
          if (centre && straightKm(centre, { lat: Number(h.lat), lng: Number(h.lon) }) > FAR_KM) return false;
          return true;
        },
      }
    : undefined;
  const search = (q: string) => searchIn(services, q, box, strict);
  // "(Raj)", "Haryana 122017" and the PIN code confuse the search: take them out (the PIN is a fallback).
  const pin = /\b(\d{6})\b/.exec(text)?.[1] ?? null;
  const clean = text
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b\d{6}\b/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/(,\s*)+$/g, "")
    .trim();
  const parts = clean.split(",").map((p) => p.trim()).filter(Boolean);
  // The full text, then without its first parts (a building name OSM doesn't know), down to two parts.
  const tries = parts.map((_, i) => parts.slice(i).join(", ")).filter((q, i) => i === 0 || q.split(",").length >= 2);
  for (const [i, q] of tries.slice(0, 4).entries()) {
    const hits = (await search(q)).filter(okSector);
    if (hits.length) return { place: toPlace(hits[0]!), precision: i === 0 ? "exact" : "area", alternatives: hits.slice(1, 3).map(toPlace) };
  }
  if (sector) {
    // Only the area is known for sure: find the sector in the usual city.
    const city = /\b(gurugram|gurgaon|noida|faridabad|delhi|bhiwadi|sohna|manesar|panipat|greater noida)\b/i.exec(text)?.[1] ?? near;
    const hits = (await search(`${sector}, ${city}`)).filter(okSector);
    if (hits.length) return { place: toPlace(hits[0]!), precision: "area", alternatives: [] };
  }
  // Then the town or city at the end of the address, then the PIN code's area.
  const town = parts.at(-1);
  if (town && parts.length > 1 && (!strictMode || townsIn(town).length > 0)) {
    const hits = await search(town);
    if (hits.length) return { place: toPlace(hits[0]!), precision: "area", alternatives: [] };
  }
  if (pin) {
    const found = (await nominatim(services, `/search?format=jsonv2&addressdetails=1&limit=1&countrycodes=in&postalcode=${pin}`)) as NominatimHit[];
    const hits = strict ? found.filter((h) => !centre || straightKm(centre, { lat: Number(h.lat), lng: Number(h.lon) }) <= FAR_KM) : found;
    if (hits.length) return { place: toPlace(hits[0]!), precision: "area", alternatives: [] };
  }
  return null;
}

export async function reversePlace(services: EngineServices, lat: number, lng: number): Promise<Place> {
  const h = (await nominatim(services, `/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${lat}&lon=${lng}`)) as NominatimHit & { error?: string };
  if (!h || h.error) {
    return { latitude: lat, longitude: lng, address: `${lat}, ${lng}`, area: null, sector: null, city: null, state: null, pincode: null, mapLink: `https://maps.google.com/?q=${lat},${lng}` };
  }
  // Keep the exact point that was shared, not the address's centre.
  return { ...toPlace(h), latitude: lat, longitude: lng, mapLink: `https://maps.google.com/?q=${lat},${lng}` };
}

/** Follows a short map link (maps.app.goo.gl/…) to the full one. */
async function expandLink(services: EngineServices, link: string): Promise<string> {
  const res = await services.http({ method: "GET", url: link, headers: { "user-agent": UA }, timeoutMs: 15_000 });
  return res.url ?? link;
}

// ---------------------------------------------------------------- where a text points, and how far

export interface Point {
  lat: number;
  lng: number;
}

/** The point a text gives: coordinates or a map link in it (exact), else a search for the place (exact, or only its area). */
export async function locateText(services: EngineServices, text: string, near: string, strict = false): Promise<{ point: Point; precision: "exact" | "area"; label: string } | null> {
  const s = text.trim();
  if (!s) return null;
  const coords = coordinatesIn(s);
  if (coords) return { point: coords, precision: "exact", label: s.replace(/https?:\/\/\S+/g, "").replace(/\s*\|\s*$/, "").trim() || `${coords.lat}, ${coords.lng}` };
  const link = /https?:\/\/\S+/i.exec(s)?.[0]?.replace(/[)\].,]+$/, "") ?? null;
  if (link && SHORT_LINK.test(link)) {
    const full = await expandLink(services, link);
    const c = coordinatesIn(full);
    if (c) return { point: c, precision: "exact", label: s.replace(link, "").replace(/^[\s|,]+|[\s|,]+$/g, "") || `${c.lat}, ${c.lng}` };
    const named = placeTextIn(full);
    if (named) {
      const hit = await findPlace(services, named, near, strict);
      if (hit) return { point: { lat: hit.place.latitude, lng: hit.place.longitude }, precision: hit.precision, label: placeLabel(hit.place) };
    }
  }
  // A note after the address ("Sohna | will meet Sunday") or a label ("Office: …") isn't part of the place.
  const first = s
    .replace(/https?:\/\/\S+/gi, " ")
    .split(/\s+\|\s+/)
    .map((x) => x.replace(/^(office|site|home|address|location)\s*:\s*/i, "").trim())
    .find((x) => /[a-z]{3}/i.test(x));
  if (!first) return null;
  const hit = await findPlace(services, first, near, strict);
  return hit ? { point: { lat: hit.place.latitude, lng: hit.place.longitude }, precision: hit.precision, label: placeLabel(hit.place) } : null;
}

/** "Sector 70, Gurugram" or the area and city: short enough for a list. */
export function placeLabel(p: Place): string {
  const parts = [p.sector ?? p.area, p.city].filter((x): x is string => Boolean(x));
  return [...new Set(parts)].join(", ") || p.address.split(",").slice(0, 2).join(",").trim();
}

/** Distance as the crow flies, in km. */
export function straightKm(a: Point, b: Point): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** Google Maps directions, which show today's traffic on the phone. */
export function directionsLink(a: Point, b: Point): string {
  return `https://www.google.com/maps/dir/?api=1&origin=${a.lat},${a.lng}&destination=${b.lat},${b.lng}&travelmode=driving`;
}

// Road distances from OpenStreetMap's public router (OSRM): free, no key, no traffic. Light use only, so one request at a time and kept.
const OSRM = "https://router.project-osrm.org";
let osrmLast = 0;
let osrmQueue: Promise<unknown> = Promise.resolve();
const routes = new Map<string, unknown>();

function osrm(services: EngineServices, path: string): Promise<unknown> {
  if (routes.has(path)) return Promise.resolve(routes.get(path));
  const run = async () => {
    const wait = osrmLast + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    osrmLast = Date.now();
    const res = await services.http({ method: "GET", url: `${OSRM}${path}`, headers: { "user-agent": UA }, timeoutMs: 20_000 });
    if (res.status >= 400) throw new StepError(`The route service answered ${res.status}`);
    const body = typeof res.body === "string" ? JSON.parse(res.body) : res.body;
    if ((body as { code?: string })?.code !== "Ok") throw new StepError("The route service found no road route");
    routes.set(path, body);
    if (routes.size > 500) routes.delete(routes.keys().next().value!);
    return body;
  };
  const p = osrmQueue.then(run, run);
  osrmQueue = p.catch(() => undefined);
  return p;
}

const lngLat = (p: Point) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`;

/** Road km and minutes (without traffic) from one point to each of the others; null for any the router couldn't do. */
export async function roadFrom(services: EngineServices, from: Point, to: Point[]): Promise<Array<{ km: number; minutes: number } | null>> {
  if (!to.length) return [];
  try {
    const body = (await osrm(services, `/table/v1/driving/${[from, ...to].map(lngLat).join(";")}?sources=0&annotations=distance,duration`)) as { distances?: Array<Array<number | null>>; durations?: Array<Array<number | null>> };
    return to.map((_, i) => {
      const m = body.distances?.[0]?.[i + 1];
      const s = body.durations?.[0]?.[i + 1];
      return typeof m === "number" && typeof s === "number" ? { km: Math.round(m / 100) / 10, minutes: Math.max(1, Math.round(s / 60)) } : null;
    });
  } catch {
    return to.map(() => null);
  }
}

// ---------------------------------------------------------------- the action

/** Map link, WhatsApp location, coordinates or a place name → where it is. */
export async function mapsPlace(p: Json, services: EngineServices): Promise<Json> {
  const input = toText(p.place).trim();
  if (!input) throw new StepError("Give a map link, coordinates or a place to find");
  const near = toText(p.near).trim();
  const link = /https?:\/\/\S+/i.exec(input)?.[0]?.replace(/[)\].,]+$/, "") ?? null;

  let coords = coordinatesIn(input);
  let text: string | null = null;
  let source = coords ? (link ? "link" : "coordinates") : "search";
  if (!coords && link && SHORT_LINK.test(link)) {
    const full = await expandLink(services, link);
    coords = coordinatesIn(full);
    text = coords ? null : placeTextIn(full);
    source = "link";
    if (!coords && !text) throw new StepError("Couldn't read a place from that map link");
  } else if (!coords && link) {
    throw new StepError("That link isn't a map link (Google Maps link or a shared location)");
  }

  if (coords) {
    const place = await reversePlace(services, coords.lat, coords.lng);
    return { found: true, source, precision: "exact", ...place } as unknown as Json;
  }
  const query = text ?? input.replace(/^location:\s*/i, "");
  const hit = await findPlace(services, query, near);
  if (!hit) {
    // A link with an address but nothing OSM knows: still give back what the link said.
    return text
      ? ({ found: true, source, precision: "link text only", address: text, sector: sectorIn(text), mapLink: link, latitude: null, longitude: null } as unknown as Json)
      : { found: false, query, note: "Nothing found. Try adding the sector, area or city." };
  }
  return {
    found: true,
    source,
    precision: hit.precision,
    ...(text ? { linkAddress: text } : {}),
    ...hit.place,
    ...(hit.alternatives.length ? { alternatives: hit.alternatives.map((a) => ({ address: a.address, mapLink: a.mapLink })) } : {}),
  } as unknown as Json;
}
