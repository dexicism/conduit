import { workflowGraphSchema } from "@conduit/core";
import { defaultParameters, getDefinition } from "@conduit/nodes";
import { describe, expect, it, vi } from "vitest";
import { initialState, runExecution } from "./runner";
import type { EngineServices, HttpRequest, Item } from "./types";

/** A tiny pretend Google Drive: folders and files with parents. */
function fakeDrive() {
  const files: Array<{ id: string; name: string; mimeType: string; parents: string[]; data?: string }> = [];
  const FOLDER = "application/vnd.google-apps.folder";
  const http = vi.fn(async (r: HttpRequest) => {
    const url = new URL(r.url);
    if (r.method === "GET" && url.pathname === "/drive/v3/files") {
      const q = url.searchParams.get("q")!;
      const parent = /'([^']+)' in parents/.exec(q)![1]!;
      const exact = /name='([^']+)'/.exec(q)?.[1];
      const part = /name contains '([^']+)'/.exec(q)?.[1];
      const hits = files.filter((f) => f.mimeType === FOLDER && f.parents.includes(parent) && (exact ? f.name === exact : f.name.includes(part!)));
      return { status: 200, headers: {}, body: { files: hits.map(({ id, name }) => ({ id, name })) } };
    }
    if (r.method === "POST" && url.pathname === "/drive/v3/files") {
      const b = JSON.parse(r.body!);
      const f = { id: `fileid0000${files.length + 1}`, name: b.name, mimeType: b.mimeType, parents: b.parents };
      files.push(f);
      return { status: 200, headers: {}, body: { id: f.id, name: f.name } };
    }
    if (r.method === "POST" && url.pathname === "/upload/drive/v3/files") {
      const parts = r.body!.split(/--conduit\S+/).filter((x) => x.trim() && x.trim() !== "--");
      const meta = JSON.parse(parts[0]!.split("\r\n\r\n")[1]!);
      const [head, data] = parts[1]!.split("\r\n\r\n");
      const f = { id: `fileid0000${files.length + 1}`, name: meta.name, mimeType: /Content-Type: (\S+)/.exec(head!)![1]!, parents: meta.parents ?? ["root"], data: data!.trim() };
      files.push(f);
      return { status: 200, headers: {}, body: { id: f.id, name: f.name, mimeType: f.mimeType } };
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (r.method === "GET" && m) {
      const f = files.find((x) => x.id === m[1])!;
      if (url.searchParams.get("alt") === "media") return { status: 200, headers: {}, body: r.binary ? f.data : "garbled" };
      return { status: 200, headers: {}, body: { id: f.id, name: f.name, mimeType: f.mimeType, size: String((f.data!.length * 3) / 4) } };
    }
    throw new Error(`unexpected ${r.method} ${r.url}`);
  });
  return { http, files };
}

function setup() {
  const drive = fakeDrive();
  const sent: Array<Record<string, unknown>> = [];
  const pdf = Buffer.from("%PDF-1.4 quotation for Mohan").toString("base64");
  const services: EngineServices = {
    http: drive.http,
    runCode: vi.fn(),
    executeWorkflow: vi.fn(),
    now: () => new Date("2026-11-30T08:00:00Z"),
    integrations: {
      apiUrl: (u: string) => u,
      credential: async () => ({ accessToken: "t" }),
      whatsappWeb: {
        readMedia: async (id: string) => (id === "6b0d0000000000000000aaaa" ? { base64: pdf, mimetype: "application/pdf", fileName: null, size: 30 } : null),
        send: async (_id: string, m: Record<string, unknown>) => {
          sent.push(m);
          return { messageId: "M1", chatId: "919800000001@s.whatsapp.net" };
        },
      },
    } as unknown as EngineServices["integrations"],
  };
  const step = async (type: string, parameters: Record<string, unknown>) => {
    const g = workflowGraphSchema.parse({
      nodes: [
        { id: "t", type: "trigger.manual", label: "t", position: { x: 0, y: 0 }, parameters: {}, connections: { main: [{ targetId: "s" }] } },
        { id: "s", type, label: "s", position: { x: 200, y: 0 }, parameters: { ...defaultParameters(getDefinition(type)!), ...parameters }, connections: {} },
      ],
    });
    const outputs: Record<string, Item[]> = {};
    const r = await runExecution({ graph: g, state: initialState(g, "t", [{ json: {} }]), services, hooks: { onStep: (s) => void (outputs[s.nodeId] = s.output?.main ?? []) } });
    if (r.status !== "success") throw new Error(r.status === "failed" ? r.error.message : r.status);
    return (outputs.s ?? []).map((i) => i.json);
  };
  return { drive, sent, step, pdf };
}

describe("Google Drive files", () => {
  it("keeps a received file in a client's folder, found again by its ID, and sends it back on WhatsApp", async () => {
    const { drive, sent, step, pdf } = setup();
    const save = { credential: "g", fileSource: "media", mediaId: "6b0d0000000000000000aaaa", fileName: "30-11-26 AIS-QT-0001 MRP Mohan.pdf", folderPath: "Quotations/BA-0016 Mohan" };
    const [first] = await step("app.drive.saveFile", save);
    expect(first).toMatchObject({ name: "30-11-26 AIS-QT-0001 MRP Mohan.pdf", mimeType: "application/pdf", folderId: "fileid00002" });
    expect(drive.files.map((f) => [f.name, f.parents[0]])).toEqual([
      ["Quotations", "root"],
      ["BA-0016 Mohan", "fileid00001"],
      ["30-11-26 AIS-QT-0001 MRP Mohan.pdf", "fileid00002"],
    ]);
    expect(drive.files[2]!.data).toBe(pdf);
    // The same client written a bit differently: same folder (by the Lead ID), no new folders.
    const [second] = await step("app.drive.saveFile", { ...save, fileName: "01-12-26 AIS-QT-0001 Discounted Mohan.pdf", folderPath: "Quotations/BA-0016 Mohan Lal" });
    expect(second).toMatchObject({ folderId: "fileid00002" });
    expect(drive.files.filter((f) => f.mimeType === "application/vnd.google-apps.folder")).toHaveLength(2);

    await step("app.whatsappWeb.send", { credential: "w", to: "+91 98000 00001", text: "Mohan's quotation", fileSource: "drive", driveFile: `https://drive.google.com/file/d/${first!.id}/view`, driveCredential: "g" });
    expect(sent.at(-1)).toMatchObject({ to: "+91 98000 00001", text: "Mohan's quotation", file: { base64: pdf, mimetype: "application/pdf", fileName: "30-11-26 AIS-QT-0001 MRP Mohan.pdf" } });
  });
});
