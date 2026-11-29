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

/** One request at a time, a little over a second apart (Nominatim's rule). */
function nominatim(services: EngineServices, path: string): Promise<unknown> {
  const hit = cache.get(path);
  if (hit !== undefined) return Promise.resolve(hit);
  const run = async () => {
    const wait = lastCall + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    const res = await services.http({ method: "GET", url: `${NOMINATIM}${path}`, headers: { "user-agent": UA, "accept-language": "en" }, timeoutMs: 20_000 });
    if (res.status === 429) throw new StepError("The map service is busy. Try again in a minute.");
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
  return box;
}

async function search(services: EngineServices, q: string, box: string | null): Promise<NominatimHit[]> {
  const base = `/search?format=jsonv2&addressdetails=1&limit=5&countrycodes=in&q=${encodeURIComponent(q)}`;
  if (box) {
    const inside = (await nominatim(services, `${base}&viewbox=${box}&bounded=1`)) as NominatimHit[];
    if (inside.length) return inside;
  }
  return (await nominatim(services, base)) as NominatimHit[];
}

/**
 * Finds a place by name or address. A sector in the text must match: "BPTP Sector 70"
 * that only finds something in Sector 57 falls back to Sector 70 itself (precision "area").
 */
export async function findPlace(services: EngineServices, text: string, near: string): Promise<{ place: Place; precision: "exact" | "area"; alternatives: Place[] } | null> {
  const box = await viewbox(services, near);
  const sector = sectorIn(text);
  const okSector = (h: NominatimHit) => !sector || new RegExp(`\\b${sector.replace(/\s+/, "\\s*")}\\b`, "i").test(h.display_name);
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
    const hits = (await search(services, q, box)).filter(okSector);
    if (hits.length) return { place: toPlace(hits[0]!), precision: i === 0 ? "exact" : "area", alternatives: hits.slice(1, 3).map(toPlace) };
  }
  if (sector) {
    // Only the area is known for sure: find the sector in the usual city.
    const city = /\b(gurugram|gurgaon|noida|faridabad|delhi|bhiwadi|sohna|manesar|panipat|greater noida)\b/i.exec(text)?.[1] ?? near;
    const hits = (await search(services, `${sector}, ${city}`, box)).filter(okSector);
    if (hits.length) return { place: toPlace(hits[0]!), precision: "area", alternatives: [] };
  }
  // Then the town or city at the end of the address, then the PIN code's area.
  const town = parts.at(-1);
  if (town && parts.length > 1) {
    const hits = await search(services, town, box);
    if (hits.length) return { place: toPlace(hits[0]!), precision: "area", alternatives: [] };
  }
  if (pin) {
    const hits = (await nominatim(services, `/search?format=jsonv2&addressdetails=1&limit=1&countrycodes=in&postalcode=${pin}`)) as NominatimHit[];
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
