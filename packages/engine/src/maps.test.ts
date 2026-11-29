import { describe, expect, it } from "vitest";
import { coordinatesIn, mapsPlace, placeTextIn, sectorIn } from "./executors/maps";
import type { EngineServices, HttpRequest } from "./types";

describe("maps: reading links and places", () => {
  it("finds coordinates in links, shared locations and text", () => {
    expect(coordinatesIn("https://www.google.com/maps/place/X/@28.4950,77.0890,17z")).toEqual({ lat: 28.495, lng: 77.089 });
    expect(coordinatesIn("https://www.google.com/maps/place/X/data=!3d28.41!4d77.04")).toEqual({ lat: 28.41, lng: 77.04 });
    expect(coordinatesIn("Location: https://maps.google.com/?q=28.4595,77.0266")).toEqual({ lat: 28.4595, lng: 77.0266 });
    expect(coordinatesIn("site is at 28.3947, 77.0223 near the gate")).toEqual({ lat: 28.3947, lng: 77.0223 });
    expect(coordinatesIn("Sector 70, plot 101")).toBeNull();
  });

  it("reads a place name or address from a link, and the sector from text", () => {
    expect(placeTextIn("https://maps.google.com/?q=Capital+Gateway,+Sector+111,+Gurugram&ftid=0x1")).toBe("Capital Gateway, Sector 111, Gurugram");
    expect(placeTextIn("https://www.google.com/maps/place/DLF+CyberHub/@28.49,77.08,17z")).toBe("DLF CyberHub");
    expect(sectorIn("BPTP sec-70 plot P 52")).toBe("Sector 70");
    expect(sectorIn("Block D, Sector 110a")).toBe("Sector 110A");
    expect(sectorIn("Tauru")).toBeNull();
  });

  it("follows a short link, and keeps a search in the sector that was asked for", async () => {
    const calls: string[] = [];
    const hit = (name: string, lat: number, lng: number, address: Record<string, string> = {}) => ({ lat: String(lat), lon: String(lng), display_name: name, boundingbox: ["28.3", "28.6", "76.8", "77.2"], address });
    const services = {
      http: async (r: HttpRequest) => {
        calls.push(r.url);
        if (r.url.startsWith("https://maps.app.goo.gl/")) {
          return { status: 200, headers: {}, body: "<html>", url: "https://maps.google.com/?q=Capital+Gateway,+Sector+111,+Gurugram,+Haryana+122017&ftid=0x1" };
        }
        const u = new URL(r.url);
        const q = u.searchParams.get("q") ?? "";
        if (u.pathname === "/reverse") return { status: 200, headers: {}, body: hit("Sector 11A, Gurugram, Haryana, 122001, India", 28.46, 77.03, { suburb: "Sector 11A", city: "Gurugram", postcode: "122001" }) };
        if (q === "Gurugram, Haryana") return { status: 200, headers: {}, body: [hit("Gurugram", 28.45, 77.02)] };
        // OSM doesn't know the building; a search for "BPTP Sector 70" lands in the wrong sector.
        if (/Capital Gateway/.test(q)) return { status: 200, headers: {}, body: [] };
        if (q === "Sector 111, Gurugram, Haryana") return { status: 200, headers: {}, body: [hit("Sector 111, Gurugram, Haryana, India", 28.52, 77.03, { suburb: "Sector 111", city: "Gurugram" })] };
        if (q === "BPTP Sector 70, Gurugram") return { status: 200, headers: {}, body: [hit("BPTP Park, Sector 57, Gurugram, Haryana, India", 28.42, 77.07)] };
        if (q === "Gurugram") return { status: 200, headers: {}, body: [hit("Gurugram, Haryana, India", 28.45, 77.02)] };
        if (q === "Sector 70, Gurugram") return { status: 200, headers: {}, body: [hit("Sector 70, Gurugram, Haryana, 122015, India", 28.39, 77.02, { suburb: "Sector 70", city: "Gurugram", postcode: "122015" })] };
        return { status: 200, headers: {}, body: [] };
      },
    } as unknown as EngineServices;

    const link = await mapsPlace({ place: "https://maps.app.goo.gl/AbCdEf123", near: "Gurugram, Haryana" }, services);
    expect(link).toMatchObject({ found: true, source: "link", precision: "area", sector: "Sector 111", linkAddress: "Capital Gateway, Sector 111, Gurugram, Haryana 122017" });

    const pin = await mapsPlace({ place: "Location: https://maps.google.com/?q=28.4595,77.0266" }, services);
    expect(pin).toMatchObject({ found: true, precision: "exact", latitude: 28.4595, longitude: 77.0266, sector: "Sector 11A", pincode: "122001", mapLink: "https://maps.google.com/?q=28.4595,77.0266" });

    const named = await mapsPlace({ place: "BPTP Sector 70, Gurugram", near: "Gurugram, Haryana" }, services);
    expect(named).toMatchObject({ found: true, source: "search", precision: "area", sector: "Sector 70", pincode: "122015" });
    // Every map service call says who's asking (the service's rule).
    expect(calls.filter((u) => u.includes("nominatim")).length).toBeGreaterThan(0);

    await expect(mapsPlace({ place: "https://example.com/not-a-map" }, services)).rejects.toThrow(/isn't a map link/);
  }, 30_000);
});
