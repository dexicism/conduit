import { workflowGraphSchema, type WorkflowGraph } from "@conduit/core";
import { defaultParameters, getDefinition } from "@conduit/nodes";
import { describe, expect, it, vi } from "vitest";
import { asTyped, fromLocalIso } from "./executors/apps";
import { initialState, runExecution } from "./runner";
import type { EngineServices, HttpRequest, Item, MemoryTurn } from "./types";

/** A tiny pretend Google Sheets: tabs of rows, read, append and set cells. */
function fakeSheets(tabs: Record<string, string[][]>) {
  const parse = (range: string) => {
    const m = /^'?(.+?)'?!([A-Z]*)(\d+)/.exec(decodeURIComponent(range));
    if (!m) throw new Error(`bad range ${range}`);
    const col = Math.max(0, [...m[2]!].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1);
    return { tab: m[1]!, col, row: Number(m[3]) - 1 };
  };
  const struck = new Set<string>();
  const http = vi.fn(async (r: HttpRequest) => {
    const body = r.body ? JSON.parse(r.body) : {};
    // Tab list, and row removal / strike-through (spreadsheets.batchUpdate)
    const names = Object.keys(tabs);
    if (r.method === "GET" && /\/spreadsheets\/[^/?]+\?fields=/.test(r.url)) return { status: 200, headers: {}, body: { sheets: names.map((title, i) => ({ properties: { sheetId: i, title } })) } };
    if (/\/spreadsheets\/[^/]+:batchUpdate$/.test(r.url)) {
      for (const q of body.requests as Array<Record<string, any>>) {
        if (q.addSheet) tabs[q.addSheet.properties.title] = [];
        if (q.deleteDimension) tabs[names[q.deleteDimension.range.sheetId]!]!.splice(q.deleteDimension.range.startIndex, 1);
        if (q.repeatCell) {
          const key = `${names[q.repeatCell.range.sheetId]}:${q.repeatCell.range.startRowIndex + 1}`;
          if (q.repeatCell.cell.userEnteredFormat.textFormat.strikethrough) struck.add(key);
          else struck.delete(key);
        }
      }
      return { status: 200, headers: {}, body: {} };
    }
    if (r.url.includes("/values:batchUpdate")) {
      for (const d of body.data as Array<{ range: string; values: string[][] }>) {
        const { tab, col, row } = parse(d.range);
        const rows = tabs[tab]!;
        while (rows.length <= row) rows.push([]);
        rows[row]![col] = d.values[0]![0]!;
      }
      return { status: 200, headers: {}, body: {} };
    }
    const m = /\/values\/([^:?]+)(:append|:clear)?/.exec(r.url)!;
    const { tab } = parse(m[1]!);
    const rows = tabs[tab];
    if (!rows) return { status: 400, headers: {}, body: { error: { code: 400, message: `Unable to parse range: ${tab}` } } };
    if (m[2] === ":clear") {
      rows.length = 0;
      return { status: 200, headers: {}, body: {} };
    }
    if (r.method === "PUT") {
      // Writes the rows from there on; null cells are skipped, like Google does.
      const { col, row } = parse(m[1]!);
      (body.values as Array<Array<string | null>>).forEach((vals, j) => {
        while (rows.length <= row + j) rows.push([]);
        vals.forEach((v, k) => {
          if (v !== null) rows[row + j]![col + k] = v;
        });
      });
      return { status: 200, headers: {}, body: { updatedRange: decodeURIComponent(m[1]!) } };
    }
    if (m[2] === ":append") {
      for (const v of body.values as Array<Array<string | null>>) rows.push(v.map((x) => x ?? ""));
      return { status: 200, headers: {}, body: { updates: { updatedRange: `${tab}!A${rows.length}:J${rows.length}` } } };
    }
    return { status: 200, headers: {}, body: { values: rows } };
  });
  return { http, tabs, struck };
}

function graph(nodes: Array<{ id: string; type: string; parameters?: Record<string, unknown>; to?: string[] }>): WorkflowGraph {
  return workflowGraphSchema.parse({
    nodes: nodes.map((n, i) => ({
      id: n.id,
      type: n.type,
      label: n.id,
      position: { x: i * 200, y: 0 },
      parameters: { ...defaultParameters(getDefinition(n.type)!), ...n.parameters },
      connections: n.to ? { main: n.to.map((t) => ({ targetId: t })) } : {},
    })),
  });
}

const FU_HEAD = ["ID", "Asked At", "Person", "Phone", "About", "Question", "Status", "Reminders", "Next Reminder", "Answer"];

function setup() {
  const sheets = fakeSheets({
    Team: [["Name", "Phone"], ["Ravi", "+91 98000 00001"], ["Shadab", "+91 98000 00009"]],
    "Follow-ups": [FU_HEAD],
    Activity: [["When", "Who", "Tab", "Row", "Name", "Change"]],
    Enquiries: [["Owner Name", "Phone No.", "Status", "Notes"], ["Mohan", "9800000101", "Site Visit Done", "old note"]],
    "Bot Rules": [["Rule"], ["Quotations go out within 2 days of a site visit"], [""], ["No customer messages after 8 pm"]],
  });
  let now = new Date("2026-11-26T08:00:00Z");
  const sent: Array<{ to: string; text?: string | null }> = [];
  const store = new Map<string, MemoryTurn[]>();
  const services: EngineServices = {
    http: sheets.http,
    runCode: vi.fn(),
    executeWorkflow: vi.fn(),
    now: () => now,
    memory: {
      load: async (n, k) => store.get(`${n}:${k}`) ?? [],
      append: async (n, k, turns) => void store.set(`${n}:${k}`, [...(store.get(`${n}:${k}`) ?? []), ...turns]),
    },
    integrations: {
      apiUrl: (u: string) => u,
      credential: async () => ({ accessToken: "t" }),
      whatsappWeb: {
        send: async (_id: string, m: { to: string; text?: string | null }) => {
          sent.push(m);
          return { messageId: `M${sent.length}`, chatId: `91${m.to.replace(/\D/g, "").slice(-10)}@s.whatsapp.net` };
        },
      },
    } as unknown as EngineServices["integrations"],
  };
  const step = async (type: string, parameters: Record<string, unknown>, input: Record<string, unknown> = {}) => {
    const g = graph([
      { id: "t", type: "trigger.manual", to: ["s"] },
      { id: "s", type, parameters: { credential: "g", spreadsheetId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", ...parameters } },
    ]);
    const outputs: Record<string, Item[]> = {};
    const r = await runExecution({ graph: g, state: initialState(g, "t", [{ json: input }]), services, hooks: { onStep: (s) => void (outputs[s.nodeId] = s.output?.main ?? []) } });
    if (r.status !== "success") throw new Error(r.status === "failed" ? r.error.message : r.status);
    return (outputs.s ?? []).map((i) => i.json);
  };
  return { sheets, sent, store, step, services, later: (min: number) => (now = new Date(now.getTime() + min * 60_000)) };
}

describe("follow-ups", () => {
  it("keeps phone numbers like +91 98000 00101 as text, so Sheets doesn't read them as a formula", () => {
    expect(asTyped("+91 98000 00101")).toBe("'+91 98000 00101");
    expect(asTyped("@home")).toBe("'@home");
    expect(asTyped("- called twice")).toBe("'- called twice");
    expect(asTyped("-250")).toBe("-250");
    expect(asTyped("9800000101")).toBe("9800000101");
    expect(asTyped("=SUM(A1:A3)")).toBe("=SUM(A1:A3)");
    expect(asTyped("28-11-26")).toBe("28-11-26");
    expect(asTyped(null)).toBeNull();
  });

  it("reads reminder times back in our format and in the formats Google Sheets shows dates in", () => {
    const want = new Date(2026, 10, 26, 15, 5).getTime();
    for (const v of ["2026-11-26 15:05", "26/11/2026 15:05:00", "26-11-26 15:05", "11/26/2026 15:05", " 26.11.2026, 15:05 "]) expect(fromLocalIso(v)).toBe(want);
    expect(fromLocalIso("soon")).toBeNull();
  });

  it("asks once, reminds after the wait, gives up after the reminders, and marks answers", async () => {
    const { sheets, sent, store, step, later } = setup();
    const ask = { sheet: "Follow-ups", whatsapp: "wa", person: "Ravi", phonesFrom: "Team", about: "Mohan", question: "Is the quotation for Mohan ready?", waitMinutes: 60 };
    expect(await step("app.followups.ask", ask)).toEqual([expect.objectContaining({ status: "asked", id: "F1", phone: "+91 98000 00001" })]);
    expect(sent).toEqual([{ to: "+91 98000 00001", text: "Is the quotation for Mohan ready?" }]);
    // In Ravi's shared memory, so the assistant understands "done".
    expect(store.get("__shared:919800000001")).toEqual([{ role: "assistant", text: "[Checker asked] Is the quotation for Mohan ready?" }]);
    // Asking the same thing again while waiting does nothing.
    expect((await step("app.followups.ask", ask))[0]).toMatchObject({ status: "already_waiting", id: "F1" });
    expect(sent).toHaveLength(1);

    expect(sheets.http.mock.calls.filter(([r]) => r.method === "POST" && r.url.includes(":append")).every(([r]) => r.url.includes("valueInputOption=RAW"))).toBe(true);
    const remind = { sheet: "Follow-ups", whatsapp: "wa", maxReminders: 2, waitMinutes: 60 };
    expect(await step("app.followups.remind", remind)).toEqual([{ none: true }]); // not yet
    later(61);
    expect((await step("app.followups.remind", remind))[0]).toMatchObject({ action: "reminded", person: "Ravi", reminders: 1 });
    expect(sent.at(-1)!.text).toBe("Reminder: Is the quotation for Mohan ready?");
    later(61);
    expect((await step("app.followups.remind", remind))[0]).toMatchObject({ action: "reminded", reminders: 2 });
    later(61);
    expect((await step("app.followups.remind", remind))[0]).toMatchObject({ action: "gave_up", person: "Ravi", about: "Mohan" });
    expect(sheets.tabs["Follow-ups"]![1]![6]).toBe("No reply");
    expect(sent).toHaveLength(3);

    // People who aren't chased: not asked, and a question already waiting is closed without a reminder.
    expect((await step("app.followups.ask", { ...ask, about: "Anil", question: "Any news on Anil?", quietPeople: "Anil, ravi" }))[0]).toMatchObject({ status: "not_asked", person: "Ravi" });
    await step("app.followups.ask", { ...ask, about: "Vikas", question: "Any news on Vikas?" });
    later(61);
    const before = sent.length;
    expect((await step("app.followups.remind", { ...remind, quietPeople: "Ravi" }))[0]).toMatchObject({ action: "closed_quietly", person: "Ravi", about: "Vikas" });
    expect(sent).toHaveLength(before);
    expect(sheets.tabs["Follow-ups"]!.at(-1)![6]).toBe("No reply");

    // A new question, answered when Ravi writes in.
    await step("app.followups.ask", { ...ask, about: "Kiran", question: "When is the site visit at Kiran's?" });
    const marked = await step("app.followups.answered", { sheet: "Follow-ups", phone: "919800000001", answer: "Tomorrow 11 am" });
    expect(marked).toEqual([{ marked: 1, about: ["Kiran"] }]);
    expect(sheets.tabs["Follow-ups"]!.at(-1)!.slice(6, 7).concat(sheets.tabs["Follow-ups"]!.at(-1)![9]!)).toEqual(["Answered", "Tomorrow 11 am"]);
    // Someone with nothing waiting, or no tab: nothing happens.
    expect(await step("app.followups.answered", { sheet: "Follow-ups", phone: "919800000009", answer: "hi" })).toEqual([{ marked: 0, about: [] }]);
    expect(await step("app.followups.answered", { sheet: "Nope", phone: "919800000009", answer: "hi" })).toEqual([{ marked: 0, about: [] }]);
  });

  it("logs sheet changes to an activity tab, and reads a tab of rules as text", async () => {
    const { sheets, step } = setup();
    await step("app.sheets.update", {
      sheet: "Enquiries",
      column: "Phone No.",
      value: "98000 00101",
      match: "phone",
      columns: [{ key: "Status", value: "Quotation Sent" }, { key: "Notes", value: "" }],
      emptyValues: "keep",
      activitySheet: "Activity",
      activityBy: "Ravi",
    });
    await step("app.sheets.append", { sheet: "Enquiries", columns: [{ key: "Owner Name", value: "Kiran" }, { key: "Phone No.", value: "9800000102" }], activitySheet: "Activity", activityBy: "Shadab" });
    const log = sheets.tabs.Activity!.slice(1).map((r) => [r[1], r[2], r[3], r[4], r[5]]);
    expect(log).toEqual([
      ["Ravi", "Enquiries", "2", "Mohan", "Status: Site Visit Done -> Quotation Sent"],
      ["Shadab", "Enquiries", "3", "Kiran", "Added: Owner Name=Kiran; Phone No.=9800000102"],
    ]);
    expect(sheets.tabs.Activity![1]![0]).toMatch(/^\d{2}-\d{2}-\d{2} \d{2}:\d{2}$/);

    const rules = await step("app.sheets.text", { sheet: "Bot Rules" });
    expect(rules).toEqual([{ text: "Rule:\n- Quotations go out within 2 days of a site visit\n- No customer messages after 8 pm", lines: 2, missing: false }]);
    // Kept for a while: a change isn't seen until the time is up.
    sheets.tabs["Bot Rules"]!.push(["New rule"]);
    expect((await step("app.sheets.text", { sheet: "Bot Rules" }))[0]!.lines).toBe(2);
    expect((await step("app.sheets.text", { sheet: "Bot Rules", cacheMinutes: 0 }))[0]!.lines).toBe(3);
    expect(await step("app.sheets.text", { sheet: "No such tab", cacheMinutes: 0 })).toEqual([{ text: "", lines: 0, missing: true }]);
  });

  it("adds a lead in the first free row, keeping what's already prepared there (formulas filled down), and keeps +91 numbers as text", async () => {
    const { sheets, step } = setup();
    // Rows 3 and 4 are prepared: only the Due column has something (a formula, in a real sheet).
    sheets.tabs.Enquiries = [["Owner Name", "Phone No.", "Status", "Due"], ["Mohan", "9800000101", "Contacted", "Due today"], ["", "", "", "x"], ["", "", "", "x"]];
    const [out] = await step("app.sheets.append", { sheet: "Enquiries", columns: [{ key: "Owner Name", value: "Kiran" }, { key: "Phone No.", value: "+91 98000 00102" }, { key: "Status", value: "New" }] });
    expect(out!.row).toBe(3);
    expect(sheets.tabs.Enquiries![2]).toEqual(["Kiran", "'+91 98000 00102", "New", "x"]);
    await step("app.sheets.append", { sheet: "Enquiries", columns: [{ key: "Owner Name", value: "Vikas" }] });
    expect(sheets.tabs.Enquiries![3]).toEqual(["Vikas", "", "", "x"]);
    expect(sheets.tabs.Enquiries).toHaveLength(4);
  });

  it("gives new rows the next ID, and rows found without one an ID too", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [["Lead ID", "Owner Name", "Phone No.", "Status"], ["BA-0007", "Mohan", "9800000101", "New"], ["BA-0012", "Kiran", "9800000102", "New"], ["", "Ravi", "9800000103", "New"]];
    const [added] = await step("app.sheets.append", { sheet: "Enquiries", idColumn: "Lead ID", idPrefix: "BA-", columns: [{ key: "Owner Name", value: "Vikas" }, { key: "Phone No.", value: "9800000104" }] });
    expect(added!.values).toMatchObject({ "Lead ID": "BA-0013", "Owner Name": "Vikas" });
    expect(sheets.tabs.Enquiries![4]![0]).toBe("BA-0013");
    // Ravi was typed in by hand without an ID: the next change gives him one.
    await step("app.sheets.update", { sheet: "Enquiries", findBy: "value", column: "Phone No.", value: "9800000103", match: "phone", idColumn: "Lead ID", idPrefix: "BA-", columns: [{ key: "Status", value: "Contacted" }] });
    expect(sheets.tabs.Enquiries![3]!.slice(0, 4)).toEqual(["BA-0014", "Ravi", "9800000103", "Contacted"]);
    // Adding through "update, or add if missing" gets an ID as well.
    const [viaUpdate] = await step("app.sheets.update", { sheet: "Enquiries", findBy: "value", column: "Phone No.", value: "9800000105", match: "phone", ifMissing: "add", idColumn: "Lead ID", idPrefix: "BA-", columns: [{ key: "Owner Name", value: "Anil" }] });
    expect(viaUpdate).toMatchObject({ action: "added", "Lead ID": "BA-0015", "Owner Name": "Anil" });
  });

  it("says how many rows match when there are more than it lists", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [["Owner Name", "Phone No.", "Status"], ...Array.from({ length: 7 }, (_, i) => [`Lead ${i}`, `98000001${i}0`, i < 5 ? "New" : "Won"])];
    const out = await step("app.sheets.find", { sheet: "Enquiries", column: "Status", value: "New", match: "equals", limit: 2 });
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ totalMatches: 5, note: "Only the first 2 of 5 matching rows are listed" });
    const all = await step("app.sheets.find", { sheet: "Enquiries", column: "Status", value: "Won", match: "equals", limit: 5 });
    expect(all).toHaveLength(2);
    expect(all[0]).toMatchObject({ totalMatches: 2 });
    expect(all[0]!.note).toBeUndefined();
  });

  it("shows extra columns (meeting time, last call) with each lead in a follow-up list", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Assigned To", "Status", "Next Follow-up", "Meeting / Visit", "Last Call Result"],
      ["BA-0007", "Mohan", "Ravi", "Contacted", "26-11-26", "26-11-26 15:00", "Talked"],
      ["BA-0008", "Kiran", "Ravi", "Won", "26-11-26", "", ""],
    ];
    const [out] = await step("app.tasks.due", { sheet: "Enquiries", which: "due", output: "summary", timezone: "Asia/Kolkata", closedStatuses: "Won, Lost", extraColumns: "Meeting / Visit, Last Call Result" });
    expect(out!.text).toContain("• Ravi: Mohan, due today [BA-0007] · Meeting / Visit: 26-11-26 15:00 · Last Call Result: Talked");
    // Cards for people: a block per lead, no IDs, the newest part of long notes.
    sheets.tabs.Enquiries![1]!.push("first call, asked for a catalogue and prices for six windows | second call, wants a site visit before deciding anything at all");
    sheets.tabs.Enquiries![0]!.push("Notes");
    const [card] = await step("app.tasks.due", { sheet: "Enquiries", which: "due", output: "person", timezone: "Asia/Kolkata", closedStatuses: "Won, Lost", extraColumns: "Meeting / Visit, Notes", layout: "cards", showIds: false });
    expect(card!.text).toBe("*Mohan*\n   ⏰ due today · Contacted\n   📅 Meeting / Visit: 26-11-26 15:00\n   📝 Notes: second call, wants a site visit before deciding anything at all");
    expect(out!.text).not.toContain("Kiran");
  });

  it("changes many rows at once by Lead ID, logs each change, and says what it couldn't do", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Assigned To", "Next Follow-up"],
      ["BA-0001", "Mohan", "", ""],
      ["BA-0002", "Kiran", "Ravi", "01-12-26"],
      ["BA-0003", "Vikas", "", ""],
    ];
    const [out] = await step("app.sheets.updateMany", {
      sheet: "Enquiries",
      findColumn: "Lead ID",
      changes: "BA-0001 | Assigned To = Ravi | Next Follow-up = 02-12-26\nBA-0002 | Assigned To = Ravi\nBA-0003 | Asigned To = Anil\nBA-0099 | Assigned To = Anil",
      activitySheet: "Activity",
      activityBy: "Vikas",
    });
    expect(out).toMatchObject({ updated: 1, unchanged: 1, problems: ['BA-0003: no column named "Asigned To"', "BA-0099: not found"] });
    expect(sheets.tabs.Enquiries![1]).toEqual(["BA-0001", "Mohan", "Ravi", "02-12-26"]);
    expect(sheets.tabs.Enquiries![3]).toEqual(["BA-0003", "Vikas", "", ""]);
    expect(sheets.tabs.Activity!.slice(1).map((r) => [r[1], r[3], r[4], r[5]])).toEqual([["Vikas", "2", "Mohan", "Assigned To: (empty) -> Ravi; Next Follow-up: (empty) -> 02-12-26"]]);
  });

  it("searches the other tabs when one of several is missing, and says which", async () => {
    const { step } = setup();
    const out = await step("app.sheets.find", { sheet: "Enquiries, Renamed Tab", column: "any", value: "Mohan", match: "contains" });
    expect(out[0]).toMatchObject({ found: true, "Owner Name": "Mohan", missingTabs: "Not searched, the tab isn't there (renamed?): Renamed Tab" });
    const none = await step("app.sheets.find", { sheet: "Enquiries, Renamed Tab", column: "any", value: "Nobody", match: "contains" });
    expect(none[0]).toMatchObject({ found: false, missingTabs: "Not searched, the tab isn't there (renamed?): Renamed Tab" });
  });

  it("finds rows by a shortened name only when exactly one row has it", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [["Owner Name", "Assigned To"], ["Nexora Hospitality (Architect Param)", ""], ["Kiran Sharma", ""], ["Kiran Verma", ""]];
    const [out] = await step("app.sheets.updateMany", { sheet: "Enquiries", findColumn: "Owner Name", changes: "Nexora Hospitality | Assigned To = Ravi\nKiran | Assigned To = Anil" });
    expect(out).toMatchObject({ updated: 1, problems: ["Kiran: 2 rows contain that (rows 3, 4); be more exact"] });
    expect(sheets.tabs.Enquiries!.map((r) => r[1])).toEqual(["Assigned To", "Ravi", "", ""]);
  });

  it("won't save a lost lead without a lost reason, in one change, many at once, or a new row", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Status", "Lost Reason", "Notes"],
      ["BA-0001", "Mohan", "Contacted", "", ""],
      ["BA-0002", "Kiran", "Contacted", "", ""],
      ["BA-0003", "Vikas", "Lost", "", "old lost lead"],
    ];
    const rule = { requireWhen: "Status = Lost, Not Interested -> Lost Reason" };
    const update = (cols: Array<{ key: string; value: string }>, value = "BA-0001") =>
      step("app.sheets.update", { sheet: "Enquiries", findBy: "value", column: "Lead ID", value, match: "equals", emptyValues: "keep", columns: cols, ...rule });
    await expect(update([{ key: "Status", value: "Lost" }, { key: "Lost Reason", value: "" }])).rejects.toThrow('Not saved: Status "Lost" needs a Lost Reason too');
    expect(sheets.tabs.Enquiries![1]![2]).toBe("Contacted");
    await update([{ key: "Status", value: "Lost" }, { key: "Lost Reason", value: "Price too high" }]);
    expect(sheets.tabs.Enquiries![1]!.slice(2, 4)).toEqual(["Lost", "Price too high"]);
    // A change that doesn't touch the status or the reason still goes through on an old lost lead.
    await update([{ key: "Notes", value: "called again" }], "BA-0003");
    expect(sheets.tabs.Enquiries![3]![4]).toBe("called again");

    const [many] = await step("app.sheets.updateMany", { sheet: "Enquiries", findColumn: "Owner Name", changes: "Kiran | Status = not interested\nVikas | Lost Reason = No response", ...rule });
    expect(many).toMatchObject({ updated: 1, problems: ['Kiran: not saved, Status "not interested" needs a Lost Reason too. Ask for it, then save both together'] });
    expect(sheets.tabs.Enquiries![2]![2]).toBe("Contacted");
    expect(sheets.tabs.Enquiries![3]![3]).toBe("No response");

    await expect(step("app.sheets.append", { sheet: "Enquiries", columns: [{ key: "Owner Name", value: "Anil" }, { key: "Status", value: "Lost" }], ...rule })).rejects.toThrow("needs a Lost Reason");
    expect(sheets.tabs.Enquiries).toHaveLength(4);
  });

  it("won't save a quotation without its amount and date, and names everything missing at once", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Status", "Quote Date", "Quote Amount", "Lost Reason", "Notes"],
      ["BA-0001", "Mohan", "Contacted", "", "", "", ""],
      ["BA-0002", "Kiran", "Quotation Sent", "", "", "", "old quote, no amount"],
    ];
    const rule = { requireWhen: "Status = Lost, Not Interested -> Lost Reason\nStatus = Quotation Sent, Negotiation -> Quote Amount, Quote Date" };
    const update = (cols: Array<{ key: string; value: string }>, value = "BA-0001") =>
      step("app.sheets.update", { sheet: "Enquiries", findBy: "value", column: "Lead ID", value, match: "equals", emptyValues: "keep", columns: cols, ...rule });
    await expect(update([{ key: "Status", value: "Quotation Sent" }])).rejects.toThrow('Not saved: Status "Quotation Sent" needs a Quote Amount and a Quote Date too. Ask for them, then save everything together');
    await expect(update([{ key: "Status", value: "Quotation Sent" }, { key: "Quote Date", value: "30-11-26" }])).rejects.toThrow('needs a Quote Amount too. Ask for it, then save both together');
    expect(sheets.tabs.Enquiries![1]![2]).toBe("Contacted");
    await update([{ key: "Status", value: "Quotation Sent" }, { key: "Quote Date", value: "30-11-26" }, { key: "Quote Amount", value: "250000" }]);
    expect(sheets.tabs.Enquiries![1]!.slice(2, 5)).toEqual(["Quotation Sent", "30-11-26", "250000"]);
    // An old quote missing its amount can still get a note; moving it to Negotiation needs the amount and date.
    await update([{ key: "Notes", value: "called" }], "BA-0002");
    expect(sheets.tabs.Enquiries![2]![6]).toBe("called");
    await expect(update([{ key: "Status", value: "Negotiation" }], "BA-0002")).rejects.toThrow("needs a Quote Amount and a Quote Date too");
    // Lost still needs only its reason.
    await expect(update([{ key: "Status", value: "Lost" }], "BA-0002")).rejects.toThrow('needs a Lost Reason too');
  });

  it("turns card markers into full cards, once per lead, with every detail and even spacing", async () => {
    const { sheets, sent, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Phone No.", "E-mail", "Enquiry Type", "Source", "Status", "Assigned To", "Next Follow-up", "Last Contacted", "Notes", "Added On", "Added By"],
      ["BA-0001", "Mohan", "9800000101", "mohan@example.com", "AIS", "Central Park Stall", "Contacted", "Ravi", "28-11-26", "25-11-26", "first call | catalogue sent | price talk | wants a site visit", "20-11-26", "Anil"],
      ["BA-0002", "Kiran", "9800000102", "", "Kent", "", "New", "", "", "", "", "", ""],
    ];
    const mohan = [
      "*Mohan* · 📞 9800000101",
      "🏷 AIS · Contacted · 👤 Ravi",
      "📅 Next follow-up: 28-11-26 (Sat), in 2 days",
      "🕑 Last contacted: 25-11-26",
      "📝 wants a site visit",
      "📝 Earlier: price talk",
      "📝 Earlier: catalogue sent (+1 older in the sheet)",
      "🗂 Source: Central Park Stall · added 20-11-26 by Anil",
      "✉️ mohan@example.com",
    ].join("\n");
    const wa = { credential: "w", cardsCredential: "g", cardsSpreadsheetId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", cardsSheet: "Enquiries", timezone: "Asia/Kolkata", hidePattern: "\\(?\\[?BA-\\d{4}\\]?\\)?" };
    await step("app.whatsappWeb.send", {
      ...wa,
      to: "+91 98000 00001",
      text: "*Ravi*, two leads need you today.\n1. Mohan wants a site visit.\n[[card BA-0001]]\n2. Kiran is new.   \n[[card BA-0002]]\n\n\n\nMohan again: [[card BA-0001]] and someone unknown [[card BA-9999]]\nThanks!",
    });
    // Empty fields still get their line, so every card has the same shape.
    const kiran = "*Kiran* · 📞 9800000102\n🏷 Kent · New · 👤 not assigned\n📅 Next follow-up: not set\n🕑 Last contacted: not recorded\n📝 No notes yet\n🗂 Source: not recorded";
    expect(sent.at(-1)!.text).toBe(`*Ravi*, two leads need you today.\n1. Mohan wants a site visit.\n\n${mohan}\n\n2. Kiran is new.\n\n${kiran}\n\nMohan again:  and someone unknown\nThanks!`);
    // A numbered list: the number starts each card, and a point after | becomes its last line.
    await step("app.whatsappWeb.send", { ...wa, to: "+91 98000 00001", text: "*Ravi*, your list for today:\n1. [[card BA-0001 | Wants a site visit, please fix a day]]\n2. [[card Kiran]]\nThank you!" });
    expect(sent.at(-1)!.text).toBe(`*Ravi*, your list for today:\n\n1. ${mohan}\n👉 Wants a site visit, please fix a day\n\n2. ${kiran}\n\nThank you!`);
    // A client named in bold without a marker still gets the card under that line; a team member's name never does.
    await step("app.whatsappWeb.send", { ...wa, to: "+91 98000 00001", text: "*Kiran*, please call *Mohan* today.\n*Due today*\nThanks", notLeads: "Kiran" });
    expect(sent.at(-1)!.text).toBe(`*Kiran*, please call *Mohan* today.\n\n${mohan}\n\n*Due today*\nThanks`);
    // In a tracked question too; a lead given in leads as well isn't added a second time.
    await step("app.followups.ask", { whatsapp: "w", person: "Ravi", phonesFrom: "Team", about: "Mohan", question: "Ravi, did the visit happen?\n[[card BA-0001]]", leads: "BA-0001", timezone: "Asia/Kolkata" });
    expect(sent.at(-1)!.text).toBe(`Ravi, did the visit happen?\n\n${mohan}`);
  });

  it("adds tidy lead cards to messages and questions, and won't send the same details twice", async () => {
    const { sheets, sent, step, services } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Phone No.", "Enquiry Type", "Status", "Assigned To", "Next Follow-up", "Last Contacted", "Notes", "Location / Address", "Quote Amount", "Quote Date", "Lost Reason", "Last Call Result"],
      ["BA-0001", "Mohan", "9800000101", "AIS", "Contacted", "Ravi", "24-11-26", "20-11-26", "asked for catalogue | wants a site visit first", "Sector 57, Gurugram", "180000", "21-11-26", "", "Talked"],
      ["BA-0002", "Kiran Sharma", "9800000102", "Brio, Architect", "Lost", "", "", "", "", "", "", "", "Price too high", ""],
      ["BA-0003", "Kiran Verma", "9800000103", "Kent", "New", "", "", "", "", "", "", "", "", ""],
    ];
    const cardOf = (r: Record<string, unknown>) => String(r.text ?? "");
    const mohan = [
      "*Mohan* · 📞 9800000101",
      "🏷 AIS · Contacted · 👤 Ravi",
      "📅 Next follow-up: 24-11-26 (Tue), overdue 2 days",
      "🕑 Last contacted: 20-11-26 · Talked",
      "📝 wants a site visit first",
      "📝 Earlier: asked for catalogue",
      "📍 Sector 57, Gurugram",
      "💰 Quote: Rs 1,80,000 · 21-11-26 (5 days ago)",
    ].join("\n");
    const lost = "*Kiran Sharma* · 📞 9800000102\n🏷 Brio, Architect · Lost · 👤 not assigned\n📅 Next follow-up: none (closed)\n🕑 Last contacted: not recorded\n📝 No notes yet\n📍 Location: not given\n💰 Quote: none yet\n❌ Lost reason: Price too high";
    const wa = { credential: "w", cardsCredential: "g", cardsSpreadsheetId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", cardsSheet: "Enquiries", timezone: "Asia/Kolkata" };

    // A question carries the cards too (and its reminders repeat them).
    await step("app.followups.ask", { whatsapp: "w", person: "Ravi", phonesFrom: "Team", about: "Mohan", question: "Ravi, any update on this one?", leads: "BA-0001", timezone: "Asia/Kolkata" });
    expect(sent.at(-1)!.text).toBe(`Ravi, any update on this one?\n\n${mohan}`);

    // By ID, exact name or phone; a name two leads share is refused.
    await expect(step("app.whatsappWeb.send", { ...wa, to: "+91 98000 00001", text: "Hi", leads: "Kiran" })).rejects.toThrow('"Kiran" matches 2 leads (Kiran Sharma 9800000102; Kiran Verma 9800000103): use the Lead ID');
    const before = sent.length;
    await step("app.whatsappWeb.send", { ...wa, to: "+91 98000 00001", text: "Ravi, Anil gave you these two:", leads: "Mohan\n9800000102", hidePattern: "\\(?BA-\\d{4}\\)?" });
    expect(sent.length).toBe(before + 1);
    expect(cardOf(sent.at(-1)!)).toBe(`Ravi, Anil gave you these two:\n\n${mohan}\n\n${lost}`);

    // IDs typed into the text are taken out.
    await step("app.whatsappWeb.send", { ...wa, to: "+91 98000 00002", text: "Please call Mohan (BA-0001) today", hidePattern: "\\(?BA-\\d{4}\\)?" });
    expect(sent.at(-1)!.text).toBe("Please call Mohan today");

    // Search results can carry the same card; scanning contacts get their own layout with remarks.
    const [hit] = await step("app.sheets.find", { sheet: "Enquiries", column: "any", value: "Mohan", match: "contains", cards: true, timezone: "Asia/Kolkata" });
    expect(hit!.card).toBe(mohan);
    sheets.tabs["Scanning (test)"] = [
      ["Name", "Designation", "Mobile number", "House number", "Sector", "Address", "Remarks", "Site / Project", "Site Stage", "Owner Name", "Owner Phone", "Visited On", "Added By", "Status", "Next Step"],
      ["Raju", "Thekedar", "9800000144", "22", "81", "", "met at site | owner abroad, call after 10th", "BPTP plot 22", "Structure", "Sunil", "9800000145", "28-11-26", "Anil", "Trying to reach owner", "call owner"],
    ];
    const [scan] = await step("app.sheets.find", { sheet: "Scanning (test)", column: "any", value: "Raju", match: "contains", cards: true, columns: "Name" });
    expect(scan!.card).toBe(
      [
        "*Raju* · 📞 9800000144",
        "🏗 Thekedar · stage: Structure · Trying to reach owner",
        "📍 BPTP plot 22 · House 22 · Sector 81",
        "👤 Owner: Sunil · 📞 9800000145",
        "📝 owner abroad, call after 10th",
        "📝 Earlier: met at site",
        "➡️ Next step: call owner",
        "🕑 Visited 28-11-26 · added by Anil",
      ].join("\n"),
    );

    // The morning list can use the same cards.
    const [list] = await step("app.tasks.due", { sheet: "Enquiries", which: "due", output: "person", timezone: "Asia/Kolkata", closedStatuses: "Won, Lost", layout: "leadCards" });
    expect(list!.text).toBe(mohan);

    // Already sent: not again, unless asked; changed details count as new.
    // Everything sent so far counts (read when asked, so later sends count too).
    services.integrations!.whatsappWeb!.recentSent = async (_c: string, to: string) => sent.filter((m) => m.to === to).map((m) => ({ text: m.text ?? "", at: "2026-11-26T07:30:00.000Z" }));
    const again = { ...wa, to: "+91 98000 00001", text: "Ravi, your leads:", leads: "BA-0001, BA-0002", skipIfSentHours: 24 };
    const n = sent.length;
    const [dup] = await step("app.whatsappWeb.send", again);
    expect(dup).toMatchObject({ sent: false, alreadySent: true, leadsAlreadySent: [{ name: "Mohan" }, { name: "Kiran Sharma" }], leadsNotSentBefore: [] });
    expect(String(dup!.sentAt)).toMatch(/^\d\d:\d\d on 26-11$/);
    const [part] = await step("app.whatsappWeb.send", { ...again, leads: "BA-0001, BA-0003" });
    expect(part).toMatchObject({ alreadySent: true, leadsAlreadySent: [{ name: "Mohan" }], leadsNotSentBefore: ["Kiran Verma"] });
    expect(sent.length).toBe(n);
    // "Send again" right away, before anyone was told it already went, doesn't count.
    const [early] = await step("app.whatsappWeb.send", { ...again, to: "+91 98000 00002", sendAgain: "yes" });
    expect(early).toMatchObject({ leadsSent: ["Mohan", "Kiran Sharma"] });
    const [second] = await step("app.whatsappWeb.send", { ...again, to: "+91 98000 00002", sendAgain: "yes" });
    expect(second).toMatchObject({ alreadySent: true });
    await step("app.whatsappWeb.send", { ...again, sendAgain: "yes" });
    expect(sent.length).toBe(n + 2);
    sheets.tabs.Enquiries![1]![8] = "asked for catalogue | wants a site visit first | site visit done";
    const [changed] = await step("app.whatsappWeb.send", { ...again, leads: "BA-0001", text: "Update:" });
    expect(changed).toMatchObject({ leadsSent: ["Mohan"] });
    expect(sent.length).toBe(n + 3);
    // WhatsApp markup: **bold** and # headings become *bold*.
    await step("app.whatsappWeb.send", { ...wa, to: "+91 98000 00003", text: "# Today\nMohan is **Lost**" });
    expect(sent.at(-1)!.text).toBe("*Today*\nMohan is *Lost*");
  });

  it("lists only some statuses when asked (open quotations)", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Assigned To", "Status", "Next Follow-up", "Quote Amount", "Quote Date"],
      ["BA-0001", "Mohan", "Ravi", "Quotation Sent", "", "250000", "26-10-26"],
      ["BA-0002", "Kiran", "Ravi", "Contacted", "", "", ""],
      ["BA-0003", "Vikas", "Anil", "Negotiation", "20-11-26", "90000", "25-11-26"],
    ];
    const [out] = await step("app.tasks.due", { sheet: "Enquiries", which: "open", output: "summary", timezone: "Asia/Kolkata", onlyStatuses: "Quotation Sent, Negotiation", extraColumns: "Quote Amount, Quote Date" });
    expect(out!.count).toBe(2);
    // A plain date says how long ago it was, so the quote's age needn't be worked out.
    expect(out!.text).toContain("Quote Amount: 250000 · Quote Date: 26-10-26 (31 days ago)");
    expect(out!.text).toContain("Quote Date: 25-11-26 (yesterday)");
    // Empty columns are left out, unless asked to show them.
    sheets.tabs.Enquiries![3]![5] = "";
    expect((await step("app.tasks.due", { sheet: "Enquiries", which: "open", output: "summary", timezone: "Asia/Kolkata", onlyStatuses: "Quotation Sent, Negotiation", extraColumns: "Quote Amount, Quote Date" }))[0]!.text).toContain("[BA-0003] · Quote Date: 25-11-26");
    const [shown] = await step("app.tasks.due", { sheet: "Enquiries", which: "open", output: "summary", timezone: "Asia/Kolkata", onlyStatuses: "Quotation Sent, Negotiation", extraColumns: "Quote Amount, Quote Date", showEmptyColumns: true });
    expect(shown!.text).toContain("[BA-0003] · Quote Amount: (empty) · Quote Date: 25-11-26 (yesterday)");
    expect(out!.text).not.toContain("Kiran");
  });

  it("strikes a row through or removes it, only if the row still has the person's number", async () => {
    const { sheets, step } = setup();
    sheets.tabs["Scanning Data"] = [["Name", "Mobile number", "Remarks"], ["Mohan", "9800000101", ""], ["Kiran", "9800000102", ""], ["Vikas", "98000 00103", ""]];
    await step("app.sheets.rowAction", { sheet: "Scanning Data", action: "strike", rowNumber: "3", checkColumn: "Mobile number", checkValue: "+91 98000 00102", activitySheet: "Activity", activityBy: "Ravi" });
    expect([...sheets.struck]).toEqual(["Scanning Data:3"]);
    // Row 2 isn't Vikas: nothing happens.
    await expect(step("app.sheets.rowAction", { sheet: "Scanning Data", action: "delete", rowNumber: "2", checkValue: "9800000103" })).rejects.toThrow(/doesn't have "9800000103" any more/);
    expect(sheets.tabs["Scanning Data"]).toHaveLength(4);
    const [gone] = await step("app.sheets.rowAction", { sheet: "Scanning Data", action: "delete", rowNumber: "4", checkValue: "9800000103", activitySheet: "Activity", activityBy: "Ravi" });
    expect(gone).toMatchObject({ action: "delete", row: 4, name: "Vikas" });
    expect(sheets.tabs["Scanning Data"]!.map((r) => r[0])).toEqual(["Name", "Mohan", "Kiran"]);
    expect(sheets.tabs.Activity!.slice(1).map((r) => [r[1], r[2], r[3], r[4], String(r[5]).slice(0, 18)])).toEqual([
      ["Ravi", "Scanning Data", "3", "Kiran", "Struck through"],
      ["Ravi", "Scanning Data", "4", "Vikas", "Removed the row: V"],
    ]);
  });

  it("fills empty cells of a column (Status = New) only in rows with a name, and logs it", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [["Owner Name", "Phone No.", "Status"], ["Mohan", "9800000101", "Contacted"], ["Kiran", "9800000102", ""], ["", "", ""], ["Vikas", "9800000103"]];
    const [out] = await step("app.sheets.fillEmpty", { sheet: "Enquiries", column: "Status", value: "New", whenColumn: "Owner Name", activitySheet: "Activity", activityBy: "Foxy" });
    expect(out).toMatchObject({ filled: 2, rows: [3, 5], names: ["Kiran", "Vikas"] });
    expect(sheets.tabs.Enquiries!.map((r) => r[2] ?? "")).toEqual(["Status", "Contacted", "New", "", "New"]);
    expect(sheets.tabs.Activity!.slice(1).map((r) => r[5])).toEqual(["Status: (empty) -> New", "Status: (empty) -> New"]);
    const [again] = await step("app.sheets.fillEmpty", { sheet: "Enquiries", column: "Status", value: "New", whenColumn: "Owner Name" });
    expect(again).toMatchObject({ filled: 0 });
    // Numbering rows that have no ID yet.
    sheets.tabs.Leads = [["Lead ID", "Owner Name"], ["BA-0007", "Mohan"], ["", "Kiran"], ["", ""], ["", "Vikas"]];
    const [ids] = await step("app.sheets.fillEmpty", { sheet: "Leads", column: "Lead ID", idPrefix: "BA-", whenColumn: "Owner Name" });
    expect(ids).toMatchObject({ filled: 2, values: ["BA-0008", "BA-0009"] });
    expect(sheets.tabs.Leads!.map((r) => r[0])).toEqual(["Lead ID", "BA-0007", "BA-0008", "", "BA-0009"]);
  });

  it("finds rows with an empty cell, and returns only the columns asked for", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [["Owner Name", "Phone No.", "Status", "Notes"], ["Mohan", "9800000101", "New", "x"], ["Kiran", "9800000102", "", "y"], ["Vikas", "9800000103", " ", "z"]];
    const out = await step("app.sheets.find", { sheet: "Enquiries", column: "Status", value: "", match: "empty", columns: "Owner Name, Status", limit: 100 });
    expect(out).toEqual([
      { found: true, row: 3, "Owner Name": "Kiran", Status: "", totalMatches: 2 },
      { found: true, row: 4, "Owner Name": "Vikas", Status: " ", totalMatches: 2 },
    ]);
    // Every row that has anything in it, even without a name.
    sheets.tabs.Enquiries.push(["", "9800000104", "", ""]);
    const all = await step("app.sheets.find", { sheet: "Enquiries", column: "any", value: "", match: "notEmpty", columns: "Phone No.", limit: 100 });
    expect(all.map((r) => r["Phone No."])).toEqual(["9800000101", "9800000102", "9800000103", "9800000104"]);
  });

  it("adds to Notes instead of replacing them, without doubling text", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [["Lead ID", "Owner Name", "Notes", "Status"], ["BA-0001", "Mohan", "old note", "New"], ["BA-0002", "Kiran", "", "New"]];
    const upd = (value: string, extra: Record<string, unknown> = {}) =>
      step("app.sheets.update", { sheet: "Enquiries", findBy: "value", column: "Lead ID", value: "BA-0001", match: "equals", appendColumns: "Notes", emptyValues: "keep", columns: [{ key: "Notes", value }, ...((extra.cols as unknown[]) ?? [])] });
    await upd("called, site visit Tuesday");
    expect(sheets.tabs.Enquiries![1]![2]).toBe("old note | called, site visit Tuesday");
    await upd("called, site visit Tuesday"); // the same again: not doubled
    expect(sheets.tabs.Enquiries![1]![2]).toBe("old note | called, site visit Tuesday");
    await upd("old note | called, site visit Tuesday | quote sent"); // old + new given anyway: kept as given
    expect(sheets.tabs.Enquiries![1]![2]).toBe("old note | called, site visit Tuesday | quote sent");
    await step("app.sheets.updateMany", { sheet: "Enquiries", findColumn: "Lead ID", appendColumns: "Notes", changes: "BA-0001 | Notes = lost, price\nBA-0002 | Notes = first note | Status = Contacted" });
    expect(sheets.tabs.Enquiries![1]![2]).toBe("old note | called, site visit Tuesday | quote sent | lost, price");
    expect(sheets.tabs.Enquiries![2]!.slice(2)).toEqual(["first note", "Contacted"]);
  });

  it("keeps a lead's history: dated notes, its Lead ID and only the new note in the log, newest first, and edits typed into the sheet", async () => {
    const { sheets, step, later } = setup();
    sheets.tabs.Enquiries = [["Lead ID", "Owner Name", "Status", "Notes", "Follow-up Due"], ["BA-0001", "Mohan", "New", "first visit", "Due today"], ["BA-0002", "Kiran", "New", "", ""]];
    sheets.tabs.Activity = [["When", "Who", "Tab", "Row", "Name", "Change", "Lead ID"]];
    const log = { activitySheet: "Activity", activityBy: "Ravi", stampAppends: true, appendColumns: "Notes", idColumn: "Lead ID" };
    const update = (leadId: string, columns: Array<{ key: string; value: string }>) =>
      step("app.sheets.update", { sheet: "Enquiries", findBy: "value", column: "Lead ID", value: leadId, match: "equals", emptyValues: "keep", ...log, columns });
    await update("BA-0001", [{ key: "Status", value: "Contacted" }, { key: "Notes", value: "called, visit Sunday" }]);
    expect(sheets.tabs.Enquiries![1]![3]).toBe("first visit | 26-11-26 Ravi: called, visit Sunday");
    await step("app.sheets.updateMany", { sheet: "Enquiries", findColumn: "Lead ID", ...log, changes: "BA-0002 | Notes = wants AIS windows" });
    expect(sheets.tabs.Enquiries![2]![3]).toBe("26-11-26 Ravi: wants AIS windows");
    later(60);
    await update("BA-0001", [{ key: "Status", value: "Site Visit Done" }]);
    expect(sheets.tabs.Activity!.slice(1).map((r) => [r[4], r[5], r[6]])).toEqual([
      ["Mohan", "Status: New -> Contacted; Notes: + 26-11-26 Ravi: called, visit Sunday", "BA-0001"],
      ["Kiran", "Notes: (empty) -> 26-11-26 Ravi: wants AIS windows", "BA-0002"],
      ["Mohan", "Status: Contacted -> Site Visit Done", "BA-0001"],
    ]);
    // A lead's history, latest first (a long one isn't cut at its oldest part).
    const hist = await step("app.sheets.find", { sheet: "Activity", column: "Lead ID", value: "BA-0001", match: "equals", newestFirst: true, limit: 1 });
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ Change: "Status: Contacted -> Site Visit Done", totalMatches: 2 });

    // Changes typed straight into the sheet go to the log too; the bot's own aren't logged twice, and formula columns are skipped.
    const track = () => step("app.sheets.trackChanges", { sheet: "Enquiries", keyColumn: "Lead ID", ignoreColumns: "Follow-up Due", activitySheet: "Activity", who: "Typed in the sheet" });
    later(60);
    expect(await track()).toEqual([{ started: true, rows: 2, changes: 0 }]);
    expect(sheets.tabs["Enquiries (last seen)"]![1]).toEqual(sheets.tabs.Enquiries![0]);
    later(60);
    sheets.tabs.Enquiries![1]![3] += " | met the son";
    sheets.tabs.Enquiries![1]![4] = "Overdue by 1 day";
    await update("BA-0002", [{ key: "Status", value: "Contacted" }]);
    sheets.tabs.Enquiries!.push(["BA-0003", "Vikas", "New", "", ""]);
    expect(await track()).toEqual([{ changes: 2, rows: 3, since: expect.stringMatching(/^26-11-26 /) }]);
    expect(sheets.tabs.Activity!.filter((r) => r[1] === "Typed in the sheet").map((r) => [r[3], r[4], r[5], r[6]])).toEqual([
      ["2", "Mohan", "Notes: + met the son", "BA-0001"],
      ["4", "Vikas", "Added in the sheet: Lead ID=BA-0003; Owner Name=Vikas; Status=New", "BA-0003"],
    ]);
    // Nothing new: nothing logged.
    later(60);
    expect(await track()).toMatchObject([{ changes: 0 }]);
  });

  it("keeps a note said again on a later day, but not the same note twice in a day", async () => {
    const { sheets, step, later } = setup();
    sheets.tabs.Enquiries = [["Lead ID", "Owner Name", "Notes"], ["BA-0001", "Mohan", ""]];
    const note = (value: string) =>
      step("app.sheets.update", { sheet: "Enquiries", findBy: "value", column: "Lead ID", value: "BA-0001", match: "equals", appendColumns: "Notes", emptyValues: "keep", stampAppends: true, activityBy: "Ravi", columns: [{ key: "Notes", value }] });
    await note("Not picking the call");
    await note("Not picking the call");
    expect(sheets.tabs.Enquiries![1]![2]).toBe("26-11-26 Ravi: Not picking the call");
    later(3 * 24 * 60);
    await note("Not picking the call");
    expect(sheets.tabs.Enquiries![1]![2]).toBe("26-11-26 Ravi: Not picking the call | 29-11-26 Ravi: Not picking the call");
  });

  it("knows the bot's own changes by Lead ID when tracking the sheet, even after a row above was removed", async () => {
    const { sheets, step, later } = setup();
    sheets.tabs.Enquiries = [["Lead ID", "Owner Name", "Status"], ["BA-0001", "Mohan", "New"], ["BA-0002", "Kiran", "New"]];
    sheets.tabs.Activity = [["When", "Who", "Tab", "Row", "Name", "Change", "Lead ID"]];
    const track = () => step("app.sheets.trackChanges", { sheet: "Enquiries", keyColumn: "Lead ID", activitySheet: "Activity", who: "Typed in the sheet" });
    await track();
    later(60);
    await step("app.sheets.update", { sheet: "Enquiries", findBy: "value", column: "Lead ID", value: "BA-0002", match: "equals", emptyValues: "keep", activitySheet: "Activity", activityBy: "Ravi", idColumn: "Lead ID", columns: [{ key: "Status", value: "Contacted" }] });
    sheets.tabs.Enquiries!.splice(1, 1); // Mohan's row deleted by hand: Kiran moves up from row 3 to row 2
    expect(await track()).toMatchObject([{ changes: 1 }]);
    expect(sheets.tabs.Activity!.filter((r) => r[1] === "Typed in the sheet").map((r) => [r[4], r[5], r[6]])).toEqual([["Mohan", "Removed from the sheet (Lead ID BA-0001)", "BA-0001"]]);
  });

  it("lists new leads nobody has called yet by when they were added, and says the time it ran", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Assigned To", "Status", "Next Follow-up", "Last Contacted", "Last Call Result", "Added On"],
      ["BA-0001", "Mohan", "Ravi", "New", "27-11-26", "", "", "26-11-26"],
      ["BA-0002", "Kiran", "Ravi", "New", "26-11-26", "", "", "25-11-26"],
      ["BA-0003", "Vikas", "Anil", "New", "", "", "Not picking the call", "24-11-26"],
      ["BA-0004", "Anil", "Anil", "New", "", "", "", "20-11-26"],
      ["BA-0005", "Sunil", "Ravi", "Contacted", "", "", "", "25-11-26"],
      ["BA-0006", "Raman", "Ravi", "New", "", "", "", ""],
    ];
    const uncalled = async (addedDaysAgo: string) => {
      const [out] = await step("app.tasks.due", { sheet: "Enquiries", which: "open", output: "summary", timezone: "Asia/Kolkata", closedStatuses: "Won, Lost", onlyStatuses: "New", onlyEmptyColumns: "Last Contacted, Last Call Result", addedDaysAgo });
      return out as { tasks: Array<{ customer: string }>; byPerson: Record<string, number>; time: string };
    };
    const names = (o: { tasks: Array<{ customer: string }> }) => o.tasks.map((t) => t.customer).sort();
    expect(names(await uncalled("1-3"))).toEqual(["Kiran"]);
    expect(names(await uncalled("1+"))).toEqual(["Anil", "Kiran"]);
    expect(names(await uncalled("0"))).toEqual(["Mohan"]);
    const all = await uncalled("");
    expect(names(all)).toEqual(["Anil", "Kiran", "Mohan", "Raman"]);
    expect(all.byPerson).toEqual({ Ravi: 3, Anil: 1 });
    expect(all.time).toBe("13:30");
    await expect(uncalled("lately")).rejects.toThrow(/isn't a range of days/);
  });

  it("gives a lead typed into the sheet its Added On and Added By with its ID, never older rows", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Status", "Added On", "Added By"],
      ["BA-0001", "Mohan", "New", "", ""],
      ["", "Kiran", "", "", ""],
      ["", "Vikas", "", "20-11-26", "Ravi"],
      ["", "", "", "", ""],
    ];
    const [out] = await step("app.sheets.fillEmpty", {
      sheet: "Enquiries",
      column: "Lead ID",
      idPrefix: "BA-",
      whenColumn: "Owner Name",
      fillAlso: "Added On = {today}\nAdded By = Typed in the sheet",
      activitySheet: "Activity",
      activityBy: "Foxy (new Lead ID)",
    });
    expect(out).toMatchObject({ filled: 2, values: ["BA-0002", "BA-0003"] });
    expect(sheets.tabs.Enquiries!.slice(1, 4)).toEqual([
      ["BA-0001", "Mohan", "New", "", ""],
      ["BA-0002", "Kiran", "", "26-11-26", "Typed in the sheet"],
      ["BA-0003", "Vikas", "", "20-11-26", "Ravi"],
    ]);
    expect(sheets.tabs.Activity!.slice(1).map((r) => r[5])).toEqual(["Lead ID: (empty) -> BA-0002; Added On: (empty) -> 26-11-26; Added By: (empty) -> Typed in the sheet", "Lead ID: (empty) -> BA-0003"]);
    await expect(step("app.sheets.fillEmpty", { sheet: "Enquiries", column: "Lead ID", idPrefix: "BA-", fillAlso: "Added On" })).rejects.toThrow(/isn't like/);
  });

  it("lists rows by conditions on other columns, by several day ranges or date columns, and from a tab with no due dates", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Assigned To", "Status", "Next Follow-up", "Lost Reason", "Last Contacted", "Added On"],
      ["BA-0001", "Mohan", "Ravi", "Not required right now", "", "", "26-08-26", ""],
      ["BA-0002", "Kiran", "Ravi", "Lost", "", "Project on hold", "", "24-08-26"],
      ["BA-0003", "Vikas", "Anil", "Lost", "", "Price too high", "26-08-26", ""],
      ["BA-0004", "Anil", "Anil", "Not required right now", "", "", "20-11-26", ""],
      ["BA-0005", "Sunil", "Ravi", "Won", "", "", "26-08-26", ""],
    ];
    const paused = async (addedDaysAgo: string) => {
      const [out] = await step("app.tasks.due", {
        sheet: "Enquiries",
        which: "open",
        output: "summary",
        timezone: "Asia/Kolkata",
        closedStatuses: "Won, Not Interested",
        onlyStatuses: "Not required right now, Lost",
        onlyWhere: "Status = Not required right now || Lost Reason = Project on hold",
        addedDaysAgo,
        addedColumn: "Last Contacted, Added On",
      });
      return ((out as { tasks: Array<{ customer: string }> }).tasks ?? []).map((t) => t.customer).sort();
    };
    expect(await paused("90-96")).toEqual(["Kiran", "Mohan"]);
    expect(await paused("1-5, 90-91")).toEqual([]);
    expect(await paused("6, 92")).toEqual(["Anil", "Mohan"]);
    await expect(step("app.tasks.due", { sheet: "Enquiries", which: "open", output: "summary", onlyWhere: "Lost Reason" })).rejects.toThrow(/isn't a condition/);

    // Raw site contacts: no due date column, the person is Added By, struck-off and already-moved ones left out.
    sheets.tabs.Scanning = [
      ["Name", "Mobile number", "Status", "Remarks", "Added By", "In Enquiries", "Visited On", "Site Stage"],
      ["Mohan", "9800000101", "New", "", "Ravi", "", "10-11-26", "Structure"],
      ["Kiran", "9800000102", "New", "Lost: not interested (01-11-26)", "Ravi", "", "", ""],
      ["Vikas", "9800000103", "New", "", "", "Yes", "", ""],
      ["Anil", "9800000104", "Not interested", "", "", "", "", ""],
      ["Sunil", "9800000105", "Trying to reach owner", "call the watchman", "", "", "", ""],
    ];
    const [scan] = await step("app.tasks.due", {
      sheet: "Scanning",
      which: "open",
      output: "summary",
      timezone: "Asia/Kolkata",
      closedStatuses: "Not interested, Moved to Enquiries",
      onlyWhere: "Remarks !~ Lost:",
      onlyEmptyColumns: "In Enquiries",
      assigneeColumn: "Added By",
      extraColumns: "Mobile number, Visited On, Site Stage",
    });
    expect(scan).toMatchObject({ count: 2, byPerson: { Ravi: 1, Unassigned: 1 } });
    expect((scan as { text: string }).text).toBe(
      "2 tasks:\n• Ravi: Mohan · Mobile number: 9800000101 · Visited On: 10-11-26 (16 days ago) · Site Stage: Structure\n• Unassigned: Sunil · Mobile number: 9800000105",
    );
  });

  it("lists leads won a week ago (or a while ago) by the activity log, and says the day", async () => {
    const { sheets, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Assigned To", "Status", "Next Follow-up", "Enquiry Type"],
      ["BA-0001", "Mohan", "Ravi", "Won", "", "Kent"],
      ["BA-0002", "Kiran", "Ravi", "Won", "", "AIS"],
      ["BA-0003", "Vikas", "Anil", "Won", "", "AIS"],
      ["BA-0004", "Anil", "Ravi", "Lost", "", "AIS"],
    ];
    sheets.tabs.Activity = [
      ["When", "Who", "Tab", "Row", "Name", "Change", "Lead ID"],
      ["27-10-26 10:00", "Ravi", "Enquiries", "4", "Vikas", "Status: Negotiation -> Won", "BA-0003"],
      ["17-11-26 11:00", "Ravi", "Enquiries", "2", "Mohan", "Status: Negotiation -> Won; Notes: + 17-11-26 Ravi: paid in full", "BA-0001"],
      ["18-11-26 09:00", "Ravi", "Enquiries", "5", "Anil", "Status: Negotiation -> Won", "BA-0004"],
      ["19-11-26 12:00", "Typed in the sheet", "Enquiries", "3", "Kiran", "Status: Quotation Sent -> Won", "BA-0002"],
      ["20-11-26 12:00", "Ravi", "Enquiries", "3", "Kiran", "Notes: + happy with the fitting", "BA-0002"],
    ];
    const won = async (changedDaysAgo: string, onlyWhere = "") => {
      const [out] = await step("app.tasks.due", {
        sheet: "Enquiries",
        which: "open",
        output: "summary",
        timezone: "Asia/Kolkata",
        closedStatuses: "Lost, Not Interested",
        onlyStatuses: "Won",
        changedTo: "Won",
        changedDaysAgo,
        onlyWhere,
        extraColumns: "Enquiry Type",
      });
      return out as { tasks: Array<{ customer: string; more?: Record<string, string> }>; text: string };
    };
    const week = await won("7-13");
    expect(week.tasks.map((t) => t.customer).sort()).toEqual(["Kiran", "Mohan"]);
    expect(week.tasks.find((t) => t.customer === "Mohan")!.more).toEqual({ "Enquiry Type": "Kent", "Won on": "17-11-26" });
    expect(week.text).toContain("Mohan, no due date [BA-0001] · Enquiry Type: Kent · Won on: 17-11-26 (9 days ago)");
    expect((await won("7-13, 28-32", "Enquiry Type ~ ais")).tasks.map((t) => t.customer).sort()).toEqual(["Kiran", "Vikas"]);
    expect((await won("182-188", "Enquiry Type ~ kent")).tasks).toEqual([]);
  });

  it("sends the plain list instead when a list an AI put together misses a lead, repeats one or adds one", async () => {
    const { sheets, sent, step } = setup();
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Phone No.", "Status", "Location / Address"],
      ["BA-0001", "Mohan", "9800000101", "Contacted", "Sector 4, Sohna"],
      ["BA-0002", "Kiran", "9800000102", "New", "DLF Phase 2"],
      ["BA-0003", "Vikas", "9800000103", "New", ""],
    ];
    const wa = { credential: "w", to: "+91 98000 00001", cardsCredential: "g", cardsSpreadsheetId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", cardsSheet: "Enquiries", timezone: "Asia/Kolkata", expectCards: "BA-0001, BA-0002", fallbackText: "PLAIN LIST" };
    const [good] = await step("app.whatsappWeb.send", { ...wa, text: "📍 *Sohna*\n[[card BA-0001]]\n\n📍 *DLF Phase 2*\n[[card BA-0002]]" });
    expect(good).not.toHaveProperty("usedFallback");
    expect(sent.at(-1)!.text).toMatch(/^📍 \*Sohna\*\n\n\*Mohan\* · 📞 9800000101[\s\S]*📍 \*DLF Phase 2\*\n\n\*Kiran\*/);
    for (const text of ["[[card BA-0001]]", "[[card BA-0001]]\n[[card BA-0002]]\n[[card BA-0001]]", "[[card BA-0001]]\n[[card BA-0002]]\n[[card BA-0003]]", ""]) {
      const [out] = await step("app.whatsappWeb.send", { ...wa, text });
      expect(out).toMatchObject({ usedFallback: true });
      expect(sent.at(-1)!.text).toBe("PLAIN LIST");
    }
  });

  /** A pretend map service (one known place) and road router (1.3 × the straight line, 36 km/h), around the fake sheets. */
  function withMaps(services: EngineServices, sheetsHttp: EngineServices["http"], opts: { routerDown?: boolean } = {}) {
    const calls = { geocode: 0, route: 0 };
    services.http = vi.fn(async (r: HttpRequest) => {
      if (r.url.includes("nominatim.openstreetmap.org")) {
        calls.geocode++;
        const q = decodeURIComponent(/[?&]q=([^&]*)/.exec(r.url)?.[1] ?? "").replace(/\+/g, " ");
        const body = /testville market/i.test(q)
          ? [{ lat: "28.4000", lon: "77.3000", display_name: "Testville Market, Sohna, Gurugram, Haryana, India", address: { suburb: "Testville", city: "Sohna" } }]
          : [];
        return { status: 200, headers: {}, body };
      }
      if (r.url.includes("router.project-osrm.org")) {
        calls.route++;
        if (opts.routerDown) return { status: 503, headers: {}, body: "busy" };
        const pts = /driving\/([^?]+)/.exec(r.url)![1]!.split(";").map((x) => x.split(",").map(Number) as [number, number]);
        const m = pts.map(([lng, lat]) => {
          const [lng0, lat0] = pts[0]!;
          const rad = (d: number) => (d * Math.PI) / 180;
          const h = Math.sin(rad(lat - lat0) / 2) ** 2 + Math.cos(rad(lat0)) * Math.cos(rad(lat)) * Math.sin(rad(lng - lng0) / 2) ** 2;
          return 2 * 6371000 * Math.asin(Math.sqrt(h)) * 1.3;
        });
        return { status: 200, headers: {}, body: { code: "Ok", distances: [m], durations: [m.map((x) => x / 10)] } };
      }
      return sheetsHttp(r);
    });
    return calls;
  }

  it("keeps where each lead and site contact is, then lists what's near a place, nearest first, with road distance", { timeout: 20_000 }, async () => {
    const { sheets, services, step } = setup();
    const calls = withMaps(services, sheets.http);
    sheets.tabs.Enquiries = [
      ["Lead ID", "Owner Name", "Status", "Assigned To", "Location / Address", "Enquiry Type"],
      ["BA-0001", "Mohan", "Contacted", "Ravi", "Sector 4, Sohna | https://maps.google.com/?q=28.2500,77.0600", "AIS"],
      ["BA-0002", "Kiran", "New", "Ravi", "28.2600, 77.0700", "Kent"],
      ["BA-0003", "Vikas", "Lost", "Anil", "28.2510, 77.0610", "AIS"],
      ["BA-0004", "Anil", "New", "Anil", "Testville Market, Sohna", "AIS"],
      ["BA-0005", "Sunil", "New", "Ravi", "will meet on Sunday", "AIS"],
      ["BA-0006", "Raman", "New", "Ravi", "", "AIS"],
    ];
    sheets.tabs.Scanning = [
      ["Name", "Designation", "Status", "Remarks", "Site / Project", "Sector", "Address"],
      ["Raja", "Site Supervisor", "New", "", "Green Villas", "", "28.2520, 77.0620"],
      ["Sujeet", "Watchman", "New", "Lost: not interested (01-11-26)", "", "", "28.2501, 77.0601"],
    ];
    const sources = "Enquiries: Location / Address\nScanning: Site / Project + Sector + Address | Remarks !~ Lost:";
    const [first] = await step("app.maps.locateRows", { sources, cacheSheet: "Map points", near: "", maxSeconds: 30 });
    expect(first).toMatchObject({ looked: 7, found: 6, notFound: 1, left: 0, rowsWithAddress: 7 });
    expect(calls.geocode).toBe(1); // coordinates and map links need no lookup, and a note with no sector, town or PIN isn't looked up
    expect(sheets.tabs["Map points"]!.map((r) => [r[0], r[3]])).toEqual([
      ["Address", "Precision"],
      ["Sector 4, Sohna | https://maps.google.com/?q=28.2500,77.0600", "exact"],
      ["28.2600, 77.0700", "exact"],
      ["28.2510, 77.0610", "exact"],
      ["Testville Market, Sohna", "exact"],
      ["will meet on Sunday", "not found"],
      ["Green Villas, 28.2520, 77.0620", "exact"],
      ["28.2501, 77.0601", "exact"],
    ]);
    const [again] = await step("app.maps.locateRows", { sources, cacheSheet: "Map points", near: "" });
    expect(again).toMatchObject({ looked: 0, left: 0, known: 6 });

    const nearby = async (extra: Record<string, unknown> = {}) =>
      (await step("app.maps.nearby", { sources, cacheSheet: "Map points", near: "", skipStatuses: "Lost, Not Interested", place: "28.2500, 77.0600", radiusKm: "5", limit: 2, ...extra }))[0] as Record<string, any>;
    const out = await nearby();
    expect(out).toMatchObject({ radiusKm: 5, total: 3, shown: 2, placeNotKnown: 2 });
    expect(out.list.map((x: { name: string }) => x.name)).toEqual(["Mohan", "Raja"]);
    expect(out.text).toBe(
      "• Enquiries: Mohan [BA-0001] · Contacted · Ravi · AIS · 0 km by road, about 1 min without traffic\n• Scanning: Raja · New · Site Supervisor · Green Villas · 0.4 km by road, about 1 min without traffic",
    );
    expect(out.list[1].directions).toBe("https://www.google.com/maps/dir/?api=1&origin=28.25,77.06&destination=28.252,77.062&travelmode=driving");
    expect((await nearby({ radiusKm: "100", limit: 10 })).total).toBe(4);
    expect((await nearby({ place: "somewhere nobody knows" }).catch((e: Error) => e.message))).toMatch(/Couldn't find that place/);
  });

  it("won't place a lead by a bare name, in a town its address doesn't name, or far from the usual area", { timeout: 30_000 }, async () => {
    const { services } = setup();
    const asked: string[] = [];
    services.http = vi.fn(async (r: HttpRequest) => {
      const q = decodeURIComponent(/[?&]q=([^&]*)/.exec(r.url)?.[1] ?? "").replace(/\+/g, " ").toLowerCase();
      const bounded = r.url.includes("bounded=1");
      asked.push(`${q}${bounded ? " (inside the box)" : ""}`);
      const hit = (name: string, lat: number, lon: number) => [{ lat: String(lat), lon: String(lon), display_name: name, address: {} }];
      let body: unknown[] = [];
      if (q === "testtown, haryana") body = [{ lat: "28.45", lon: "77.05", display_name: "Testtown", boundingbox: ["28.35", "28.55", "76.95", "77.15"] }];
      else if (q === "panipat") body = bounded ? hit("Panipat Chowk, Central, Delhi, India", 28.64, 77.22) : hit("Panipat, Haryana, India", 29.39, 76.97);
      else if (q.includes("jaipur")) body = hit("Malviya Nagar, Jaipur, Rajasthan, India", 26.85, 75.81);
      else if (q.includes("aft")) body = hit("Aft Street, Mudaliarpet, Puducherry, India", 11.93, 79.81);
      return { status: 200, headers: {}, body };
    });
    const { findPlace } = await import("./executors/maps");
    const near = "Testtown, Haryana";
    expect(await findPlace(services, "aft", near, true)).toBeNull(); // no sector, town or PIN: not even looked up
    expect(asked.some((a) => a.includes("aft"))).toBe(false);
    expect((await findPlace(services, "aft", near))?.place.city ?? null).toBeNull(); // live find_place still searches (and shows what it found)
    const panipat = await findPlace(services, "Panipat", near, true);
    expect(panipat?.place.address).toBe("Panipat, Haryana, India"); // the Delhi shop inside the box is refused: the address says Panipat
    expect(await findPlace(services, "Plot 5, Malviya Nagar, Jaipur", near, true)).toBeNull(); // the right town, but 230 km away
  });

  it("says how far a place is from the office by road, and falls back to a straight line when the router is down", { timeout: 20_000 }, async () => {
    const { sheets, services, step } = setup();
    withMaps(services, sheets.http);
    await expect(step("app.maps.distance", { to: "28.2600, 77.0700", homeName: "the office" })).rejects.toThrow(/the office's location isn't set yet/);
    const [out] = await step("app.maps.distance", { to: "28.2600, 77.0700", home: "https://maps.google.com/?q=28.2400,77.0500" });
    expect(out).toMatchObject({ from: { place: "the office", precision: "exact" }, roadKm: 3.9, minutesWithoutTraffic: 6, straightKm: 3 });
    expect(out!.directions).toContain("origin=28.24,77.05&destination=28.26,77.07");
    withMaps(services, sheets.http, { routerDown: true });
    const [down] = await step("app.maps.distance", { to: "28.3600, 77.1700", from: "28.3400, 77.1500" });
    expect(down).not.toHaveProperty("roadKm");
    expect(down).toMatchObject({ from: { place: "28.3400, 77.1500" }, straightKm: 3, note: expect.stringMatching(/only the straight-line distance/) });
  });

  it("makes invoices: asks for what's missing, sends drafts back, and numbers, saves and logs final ones", { timeout: 20_000 }, async () => {
    const { sheets, services, sent, step } = setup();
    sheets.tabs["Invoice Settings"] = [
      ["Setting", "Value"],
      ["Company Name", "Test Traders"],
      ["Address", "Shop 4, Main Road"],
      ["City and PIN", "Sohna 122103"],
      ["State", "Haryana"],
      ["GSTIN", "06ABCDE1234F1Z5"],
      ["Number Prefix", "TT"],
      ["Drive Folder", "TT Invoices"],
      ["Allow final tax invoices", "NO"],
      ["Terms: tax invoice", "Goods once sold are not taken back."],
    ];
    const uploads: string[] = [];
    const sheetsHttp = services.http;
    services.http = vi.fn(async (r: HttpRequest) => {
      if (r.url.includes("/drive/v3/files?") && r.method === "GET") return { status: 200, headers: {}, body: { files: [] } };
      if (r.url.endsWith("/drive/v3/files?fields=id,name")) return { status: 200, headers: {}, body: { id: `F${uploads.length}`, name: "folder" } };
      if (r.url.includes("/upload/drive/v3/files")) {
        uploads.push(/"name":"([^"]+)"/.exec(String(r.body))![1]!);
        return { status: 200, headers: {}, body: { id: `D${uploads.length}`, webViewLink: `https://drive.google.com/file/d/D${uploads.length}/view` } };
      }
      return sheetsHttp(r);
    });
    const base = { kind: "tax invoice", clientName: "Mohan", clientAddress: "House 12, Sector 4, Sohna, Gurugram", items: "Sliding window | 7610 | 2 Nos | 18500 | 18", sendWith: "w", sendTo: "+91 98000 00001", madeBy: "Ravi", date: "26-11-26" };
    // Missing GST rate and HSN: nothing is made, and everything missing is listed.
    const [missing] = await step("app.invoice.make", { ...base, items: "Sliding window | | 2 Nos | 18500 |" });
    expect(missing).toMatchObject({ made: false, missing: ["the GST rate in %", "the HSN/SAC code"] });
    // A draft: no number, sent back to the chat, nothing logged.
    const [draft] = await step("app.invoice.make", { ...base, draft: "yes" });
    expect(draft).toMatchObject({ made: true, draft: true, number: null, total: 43660, totalText: "Rs. 43,660.00", cgst: 3330, sgst: 3330 });
    expect(sent.at(-1)!.text).toMatch(/^DRAFT tax invoice for Mohan: Rs\. 43,660\.00/);
    expect(sheets.tabs.Invoices).toBeUndefined();
    // Final tax invoices are switched off until the owner confirms the numbering.
    await expect(step("app.invoice.make", { ...base, draft: "no" })).rejects.toThrow(/switched off/);
    // A final proforma: the first number of its series, saved to Drive and logged; the next one counts on.
    const [pi] = await step("app.invoice.make", { ...base, kind: "proforma", draft: "no", leadId: "BA-0001" });
    expect(pi).toMatchObject({ made: true, draft: false, number: "TT/PI/26-27/0001", link: "https://drive.google.com/file/d/D1/view" });
    expect(uploads).toEqual(["TT-PI-26-27-0001 Mohan.pdf"]);
    expect(sheets.tabs.Invoices![0]).toEqual(["Number", "Type", "Date", "Client", "Lead ID", "Phone", "Client GSTIN", "Place of Supply", "Taxable", "CGST", "SGST", "IGST", "Total", "Status", "Drive Link", "Drive File ID", "Made By", "Notes"]);
    expect(sheets.tabs.Invoices![1]!.slice(0, 5)).toEqual(["TT/PI/26-27/0001", "PROFORMA INVOICE", "26-11-26", "Mohan", "BA-0001"]);
    sheets.tabs["Invoice Settings"]!.find((r) => r[0] === "Allow final tax invoices")![1] = "YES";
    const [inv] = await step("app.invoice.make", { ...base, draft: "no" });
    const [inv2] = await step("app.invoice.make", { ...base, draft: "no", clientName: "Kiran" });
    expect([inv!.number, inv2!.number]).toEqual(["TT/26-27/0001", "TT/26-27/0002"]);
    expect(sheets.tabs.Invoices!.slice(1).map((r) => [r[0], r[12], r[13]])).toEqual([
      ["TT/PI/26-27/0001", 43660, "Issued"],
      ["TT/26-27/0001", 43660, "Issued"],
      ["TT/26-27/0002", 43660, "Issued"],
    ]);
    expect(sent.at(-1)!.text).toBe("TAX INVOICE TT/26-27/0002 for Kiran: Rs. 43,660.00");
  });

  it("backs the spreadsheet up to a Drive folder as an Excel file and keeps only the newest few", async () => {
    const { services, step } = setup();
    const binned: string[] = [];
    const uploads: string[] = [];
    let stored = [
      { id: "old3", name: "Leads backup 19-11-26.xlsx" },
      { id: "old2", name: "Leads backup 12-11-26.xlsx" },
      { id: "old1", name: "Leads backup 05-11-26.xlsx" },
      { id: "other", name: "Leads backup notes.txt" },
    ];
    services.http = vi.fn(async (r: HttpRequest) => {
      if (r.url.includes("fields=properties.title")) return { status: 200, headers: {}, body: { properties: { title: "Leads" } } };
      if (r.url.includes("/export?format=xlsx")) return { status: 200, headers: {}, body: "UEsDBBQAAAAIAA==" };
      if (r.url.includes("/drive/v3/files?") && r.method === "GET" && r.url.includes("folder")) return { status: 200, headers: {}, body: { files: [] } };
      if (r.url.endsWith("/drive/v3/files?fields=id,name")) return { status: 200, headers: {}, body: { id: "F1", name: "Backups" } };
      if (r.url.includes("/upload/drive/v3/files")) {
        const name = /"name":"([^"]+)"/.exec(String(r.body))![1]!;
        uploads.push(name);
        stored = [{ id: "new", name }, ...stored];
        return { status: 200, headers: {}, body: { id: "new", name, webViewLink: "https://drive.google.com/file/d/new/view" } };
      }
      if (r.url.includes("/drive/v3/files?") && r.method === "GET") return { status: 200, headers: {}, body: { files: stored } };
      if (r.method === "PATCH") {
        binned.push(/files\/([^?]+)/.exec(r.url)![1]!);
        return { status: 200, headers: {}, body: {} };
      }
      throw new Error(`unexpected ${r.method} ${r.url}`);
    });
    const [out] = await step("app.sheets.backup", { folderPath: "BA Backups", keep: 2 });
    expect(uploads).toEqual(["Leads backup 26-11-26.xlsx"]);
    expect(binned).toEqual(["old2", "old1"]);
    expect(out).toMatchObject({ name: "Leads backup 26-11-26.xlsx", bytes: 12, kept: 2, movedToBin: ["Leads backup 12-11-26.xlsx", "Leads backup 05-11-26.xlsx"] });
  });

  it("reads a tab once per AI turn, and again after a change", async () => {
    const { sheets, services } = setup();
    const find = (id: string) => ({
      id,
      type: "tool.app.sheets.find",
      label: id,
      position: { x: 0, y: 200 },
      parameters: { ...defaultParameters(getDefinition("tool.app.sheets.find")!), credential: "g", spreadsheetId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", sheet: "Enquiries", toolName: id, column: "any", value: "={{AI('value', `What`, 'string')}}", match: "contains" },
      connections: {},
    });
    const upd = {
      id: "upd",
      type: "tool.app.sheets.update",
      label: "upd",
      position: { x: 0, y: 200 },
      parameters: { ...defaultParameters(getDefinition("tool.app.sheets.update")!), credential: "g", spreadsheetId: "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", sheet: "Enquiries", toolName: "upd", column: "Phone No.", value: "9800000101", match: "phone", columns: [{ key: "Status", value: "Won" }] },
      connections: {},
    };
    const g = workflowGraphSchema.parse({
      nodes: [
        { id: "t", type: "trigger.manual", label: "t", position: { x: 0, y: 0 }, parameters: {}, connections: { main: [{ targetId: "agent" }] } },
        {
          id: "agent",
          type: "ai.agent",
          label: "agent",
          position: { x: 200, y: 0 },
          parameters: { ...defaultParameters(getDefinition("ai.agent")!), prompt: "go", instructions: "x" },
          connections: { tool: [{ targetId: "f1", targetHandle: "agent" }, { targetId: "f2", targetHandle: "agent" }, { targetId: "upd", targetHandle: "agent" }] },
        },
        find("f1"),
        find("f2"),
        upd,
      ],
    });
    let round = 0;
    const results: string[] = [];
    const svc: EngineServices = {
      ...services,
      llm: {
        chat: async (req) => {
          const last = req.messages.at(-1)!.content[0] as { type: string; content?: string };
          if (last.type === "tool_result") results.push(last.content!);
          round++;
          const call = (name: string) => ({ content: [{ type: "tool_use" as const, id: `c${round}`, name, input: { value: "mohan" } }], stopReason: "tool_use" as const, model: "m", usage: { inputTokens: 1, outputTokens: 1 } });
          if (round === 1) return call("f1");
          if (round === 2) return call("f2");
          if (round === 3) return call("upd");
          if (round === 4) return call("f1");
          return { content: [{ type: "text", text: "done" }], stopReason: "end_turn", model: "m", usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    };
    const reads = () => sheets.http.mock.calls.filter(([r]) => r.method === "GET" && r.url.includes("Enquiries")).length;
    const before = reads();
    const r = await runExecution({ graph: g, state: initialState(g, "t", [{ json: {} }]), services: svc });
    expect(r.status).toBe("success");
    // f1 reads, f2 uses the copy, the update reads (from the cache too) and writes, f1 reads fresh data.
    expect(reads() - before).toBe(2);
    expect(results.at(-1)).toContain("Won");
  });
});
