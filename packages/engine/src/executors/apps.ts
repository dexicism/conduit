import type { KeyValuePair } from "@conduit/nodes";
import type { EngineServices, Executor, HttpResponse, IntegrationServices, Item } from "../types";
import { StepError, SHARED_MEMORY } from "../types";
import { parseJsonParam, toNumber, toText } from "../values";
import { MORE_APP_ACTIONS } from "./apps-more";
import { directionsLink, locateText, mapsPlace, roadFrom, straightKm, type Point } from "./maps";
import { computeDoc, DOC_KINDS, docKindOf, financialYear, inr, missingFor, nextNumber, parseItems, renderDocPdf, stateOf, type Company, type DocIn, type DocKind } from "../invoice";
import { WHATSAPP_WEB_ACTIONS } from "./apps-whatsapp-web";

type Json = Record<string, unknown>;
/** One app action, run with resolved parameters. Returns one result or several (one item each). */
export type AppAction = (p: Json, services: EngineServices) => Promise<Json | Json[]>;

function integrations(services: EngineServices): IntegrationServices {
  if (!services.integrations) throw new StepError("Connected apps aren't set up on this server");
  return services.integrations;
}

export async function account(p: Json, app: string, services: EngineServices) {
  const id = toText(p.credential);
  if (!id) throw new StepError("Choose an account to use");
  return integrations(services).credential(id, app);
}

async function callJson(
  services: EngineServices,
  req: { method: string; url: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number },
): Promise<HttpResponse> {
  const headers: Record<string, string> = { accept: "application/json", ...(req.headers ?? {}) };
  // A change to a spreadsheet makes earlier reads of it stale.
  if (req.method !== "GET" && services.readCache && /sheets\.googleapis\.com\/v4\/spreadsheets\//.test(req.url)) services.readCache.clear();
  let body: string | undefined;
  if (req.body !== undefined) {
    body = JSON.stringify(req.body);
    headers["content-type"] = "application/json";
  }
  return services.http({
    method: req.method,
    url: integrations(services).apiUrl(req.url),
    headers,
    body,
    timeoutMs: req.timeoutMs ?? 30_000,
  });
}

/** Strips CR/LF so values can't add mail headers. */
function headerSafe(v: string): string {
  return v.replace(/[\r\n]+/g, " ").trim();
}

function addressList(v: unknown): string {
  const list = toText(v)
    .split(/[,;]/)
    .map((s) => headerSafe(s))
    .filter(Boolean);
  if (!list.length) throw new StepError("Add at least one recipient");
  for (const a of list) {
    const email = /<([^>]+)>/.exec(a)?.[1] ?? a;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new StepError(`"${a}" is not a valid email address`);
  }
  return list.join(", ");
}

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

const telegramSend: AppAction = async (p, services) => {
  const { botToken } = await account(p, "telegram", services);
  const text = toText(p.text);
  if (!text.trim()) throw new StepError("Text is empty");
  if (text.length > 4096) throw new StepError("Telegram messages can be at most 4096 characters");
  const res = await callJson(services, {
    method: "POST",
    url: `https://api.telegram.org/bot${botToken}/sendMessage`,
    body: {
      chat_id: toText(p.chatId),
      text,
      ...(p.parseMode && p.parseMode !== "none" ? { parse_mode: toText(p.parseMode) } : {}),
    },
  });
  const b = res.body as { ok?: boolean; description?: string; result?: { message_id: number; date: number; text?: string; chat: { id: number } } };
  if (!b?.ok || !b.result) throw new StepError(`Telegram: ${b?.description ?? `request failed with status ${res.status}`}`);
  return {
    messageId: b.result.message_id,
    chatId: b.result.chat.id,
    date: new Date(b.result.date * 1000).toISOString(),
    text: b.result.text ?? text,
  };
};

// ---------------------------------------------------------------------------
// Slack
// ---------------------------------------------------------------------------

const slackSend: AppAction = async (p, services) => {
  const { botToken } = await account(p, "slack", services);
  const res = await callJson(services, {
    method: "POST",
    url: "https://slack.com/api/chat.postMessage",
    headers: { authorization: `Bearer ${botToken}` },
    body: { channel: toText(p.channel).trim(), text: toText(p.text) },
  });
  const b = res.body as { ok?: boolean; error?: string; channel?: string; ts?: string };
  if (!b?.ok) {
    const hint =
      b?.error === "not_in_channel" ? " (invite the bot to the channel first)" : b?.error === "channel_not_found" ? " (check the channel name or ID)" : "";
    throw new StepError(`Slack: ${b?.error ?? `request failed with status ${res.status}`}${hint}`);
  }
  return { ok: true, channel: b.channel, ts: b.ts };
};

// ---------------------------------------------------------------------------
// Google
// ---------------------------------------------------------------------------

function googleError(res: HttpResponse, what: string): StepError {
  const b = res.body as { error?: { message?: string } | string; error_description?: string };
  const msg = typeof b?.error === "object" ? b.error?.message : (b?.error_description ?? b?.error);
  return new StepError(`${what}: ${msg ?? `request failed with status ${res.status}`}`);
}

function encodeHeaderWord(v: string): string {
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, "utf8").toString("base64")}?=`;
}

/** RFC 5322 message, base64url-encoded for the Gmail API. */
export function buildMime(msg: { to: string; subject: string; body: string; html: boolean }): string {
  const lines = [
    `To: ${msg.to}`,
    `Subject: ${encodeHeaderWord(headerSafe(msg.subject))}`,
    "MIME-Version: 1.0",
    `Content-Type: ${msg.html ? "text/html" : "text/plain"}; charset="UTF-8"`,
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(msg.body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n"),
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

const gmailSend: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const raw = buildMime({ to: addressList(p.to), subject: toText(p.subject), body: toText(p.body), html: p.bodyType === "html" });
  const res = await callJson(services, {
    method: "POST",
    url: "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    headers: { authorization: `Bearer ${accessToken}` },
    body: { raw },
  });
  if (res.status >= 400) throw googleError(res, "Gmail");
  const b = res.body as { id: string; threadId: string };
  return { id: b.id, threadId: b.threadId };
};

function header(h: Array<{ name?: string; value?: string }> | undefined, name: string): string {
  return h?.find((x) => x.name?.toLowerCase() === name)?.value ?? "";
}

/** Plain text of a Gmail message: the text/plain part, or the HTML part without tags. */
function gmailBody(part: { mimeType?: string; body?: { data?: string }; parts?: unknown[] } | undefined): string {
  if (!part) return "";
  const decode = (d?: string) => (d ? Buffer.from(d.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8") : "");
  if (part.mimeType === "text/plain" && part.body?.data) return decode(part.body.data);
  const kids = (part.parts ?? []) as Array<typeof part>;
  const plain = kids.map(gmailBody).find((t) => t.trim());
  if (plain) return plain;
  if (part.mimeType === "text/html" && part.body?.data) {
    return decode(part.body.data)
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>|<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  return decode(part.body?.data);
}

const gmailSearch: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const q = toText(p.query).trim();
  const max = Math.min(25, Math.max(1, Math.floor(toNumber(p.limit ?? 5, "Max emails"))));
  const auth = { authorization: `Bearer ${accessToken}` };
  const list = await callJson(services, {
    method: "GET",
    url: `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${max}${q ? `&q=${encodeURIComponent(q)}` : ""}`,
    headers: auth,
  });
  if (list.status === 403) throw new StepError("Gmail: Conduit isn't allowed to read mail yet. Open Connected apps and press Reconnect on the Google account.");
  if (list.status >= 400) throw googleError(list, "Gmail");
  const ids = ((list.body as { messages?: Array<{ id: string }> }).messages ?? []).map((m) => m.id);
  const out: Json[] = [];
  for (const id of ids) {
    const res = await callJson(services, { method: "GET", url: `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`, headers: auth });
    if (res.status >= 400) throw googleError(res, "Gmail");
    const m = res.body as { id: string; threadId: string; snippet?: string; internalDate?: string; labelIds?: string[]; payload?: { headers?: Array<{ name?: string; value?: string }> } & Parameters<typeof gmailBody>[0] };
    const body = gmailBody(m.payload).trim();
    out.push({
      id: m.id,
      threadId: m.threadId,
      from: header(m.payload?.headers, "from"),
      to: header(m.payload?.headers, "to"),
      subject: header(m.payload?.headers, "subject"),
      date: m.internalDate ? new Date(Number(m.internalDate)).toISOString() : header(m.payload?.headers, "date"),
      unread: (m.labelIds ?? []).includes("UNREAD"),
      snippet: m.snippet ?? "",
      body: body.length > 8000 ? `${body.slice(0, 8000)}\n…(cut)` : body,
    });
  }
  return out.length ? out : { found: false };
};

/** Accepts a spreadsheet URL or a bare ID. */
export function spreadsheetIdOf(v: unknown): string {
  const s = toText(v).trim();
  const fromUrl = /\/spreadsheets\/d\/([A-Za-z0-9_-]+)/.exec(s)?.[1];
  const id = fromUrl ?? s;
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) throw new StepError("Enter a spreadsheet URL or ID");
  return id;
}

function sheetRange(sheet: unknown, cells: string): string {
  const name = toText(sheet).trim() || "Sheet1";
  return `'${name.replace(/'/g, "''")}'!${cells}`;
}

function sheetsUrl(id: string, range: string, suffix = "") {
  return `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(range)}${suffix}`;
}

async function readHeader(services: EngineServices, token: string | undefined, id: string, sheet: unknown): Promise<string[]> {
  const res = await callJson(services, { method: "GET", url: sheetsUrl(id, sheetRange(sheet, "1:1")), headers: { authorization: `Bearer ${token}` } });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
  const header = ((res.body as { values?: unknown[][] }).values?.[0] ?? []).map((h) => toText(h).trim());
  if (!header.some(Boolean)) throw new StepError("The sheet's first row needs column names");
  return header;
}

/**
 * Values are written as if typed in, so dates and numbers become real dates and
 * numbers. But Sheets also reads text starting with + or @ (or - before a word)
 * as a formula: "+91 98181 50299" turns into #ERROR!. Those are kept as text.
 * Text starting with = is left alone, so formulas still work.
 */
export function asTyped(v: string | null): string | null {
  if (v === null) return null;
  const s = v.trimStart();
  if (/^[+@]/.test(s) || (/^-/.test(s) && !/^-\s*[\d.,]+%?$/.test(s))) return `'${v}`;
  return v;
}

/**
 * "Add to" columns (e.g. Notes): the new text goes after what's there, joined with " | ",
 * so a short update can never wipe the old notes. Returns null when nothing would change.
 * Without a stamp, text that's already there isn't added twice. With a stamp ("01-12-26 Ravi: ",
 * before the new part only, so each note says when and who), only the same note by the same
 * person on the same day is a repeat: "Not picking the call" on Monday and again on Thursday are both kept.
 */
function appendTo(existing: string, added: string, stamp = ""): string | null {
  const old = existing.trim();
  const add = added.trim();
  if (!add) return null;
  if (!old) return `${stamp}${add}`;
  if (add === old) return null;
  if (stamp) {
    const newest = old.split(" | ").pop()!.trim();
    if (newest === `${stamp}${add}`.trim()) return null;
  } else if (old.includes(add)) return null;
  // Given the whole thing (old + new) anyway: keep it as given.
  if (add.startsWith(old)) return add;
  return `${old} | ${stamp}${add}`;
}

/** "01-12-26 Ravi: " before each new note, when the step asks for it (the date, and who from Changed by). */
function noteStamp(p: Json, services: EngineServices): string {
  if (!(p.stampAppends === true || toText(p.stampAppends) === "true")) return "";
  const who = toText(p.activityBy).trim();
  return `${localStamp(services.now()).slice(0, 8)}${who ? ` ${who}` : ""}: `;
}

/**
 * Rules like "Status = Lost, Not Interested -> Lost Reason" (one per line): a row can't be
 * saved in that state while the other column is empty, e.g. a lost lead needs its reason.
 * Several columns after the arrow ("-> Quote Amount, Quote Date") must all be filled.
 */
function requireRules(p: Json, header: string[]) {
  return toText(p.requireWhen)
    .split(/\r?\n|;/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = /^(.+?)=(.+?)->(.+)$/.exec(l);
      if (!m) throw new StepError(`"${l}" isn't a rule like: Status = Lost -> Lost Reason`);
      const need = m[3]!
        .split(",")
        .map((n) => n.trim())
        .filter(Boolean)
        .map((n) => columnIndex(header, n));
      return { col: columnIndex(header, m[1]!), values: m[2]!.split(/[,|]/).map((v) => norm(v)).filter(Boolean), need };
    });
}

/** The rule a row would break once changed (only rules the change touches count), as a sentence naming everything missing; null when fine. */
function brokenRule(rules: ReturnType<typeof requireRules>, header: string[], after: Array<string | null>, touched: Iterable<number>): string | null {
  const t = new Set(touched);
  for (const r of rules) {
    if (!t.has(r.col) && !r.need.some((c) => t.has(c))) continue;
    const v = (after[r.col] ?? "").trim();
    if (!r.values.includes(norm(v))) continue;
    const missing = r.need.filter((c) => !(after[c] ?? "").trim()).map((c) => `a ${header[c]}`);
    if (!missing.length) continue;
    if (missing.length === 1) return `${header[r.col]} "${v}" needs ${missing[0]} too. Ask for it, then save both together`;
    return `${header[r.col]} "${v}" needs ${missing.slice(0, -1).join(", ")} and ${missing.at(-1)} too. Ask for them, then save everything together`;
  }
  return null;
}

function appendColumnSet(p: Json, header: string[]): Set<number> {
  return new Set(
    toText(p.appendColumns)
      .split(",")
      .map((n) => n.trim().toLowerCase())
      .filter(Boolean)
      .map((n) => header.findIndex((h) => h.trim().toLowerCase() === n))
      .filter((i) => i >= 0),
  );
}

/** The next ID after the highest one in a column: BA-0007 after BA-0006 (at least 4 digits). */
export function nextId(rows: string[][], col: number, prefix: string): string {
  const re = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)$`, "i");
  let max = 0;
  let width = 4;
  for (const r of rows) {
    const m = re.exec((r[col] ?? "").trim());
    if (m) {
      max = Math.max(max, Number(m[1]));
      width = Math.max(width, m[1]!.length);
    }
  }
  return `${prefix}${String(max + 1).padStart(width, "0")}`;
}

function idOptions(p: Json, header: string[]): { idCol: number; idPrefix: string } | undefined {
  const name = toText(p.idColumn).trim();
  if (!name) return undefined;
  return { idCol: columnIndex(header, name), idPrefix: toText(p.idPrefix) };
}

/** One add at a time per tab (in this process), so two messages at once can't pick the same row. */
const addLocks = new Map<string, Promise<unknown>>();

/**
 * Adds a row in the first row after the data. Many sheets are prepared with
 * formulas filled down (a serial number, "Follow-up Due"): Google's append would
 * insert a new row above those, without the formulas. Writing into that row
 * instead keeps them, because only the cells we fill are written (null cells
 * are skipped). Falls back to append when the sheet has no room left.
 */
async function addRow(
  services: EngineServices,
  token: string | undefined,
  id: string,
  sheet: unknown,
  row: Array<string | null>,
  ids?: { idCol: number; idPrefix: string },
): Promise<{ row: number | null; updatedRange: string }> {
  const key = `${id}|${toText(sheet)}`;
  const run = async () => {
    const { rows } = await readTableUncached(services, token, id, sheet, 20_000);
    // The new row's ID, worked out inside the lock so two adds can't get the same one.
    if (ids && !(row[ids.idCol] ?? "").trim()) row[ids.idCol] = nextId(rows, ids.idCol, ids.idPrefix);
    const cols = row.map((v, c) => (v === null ? -1 : c)).filter((c) => c >= 0);
    let last = -1;
    rows.forEach((r, i) => {
      if (cols.some((c) => (r[c] ?? "").trim())) last = i;
    });
    const target = last + 3; // the header is row 1, data row i is row i + 2
    const range = sheetRange(sheet, `A${target}:${columnLetter(row.length - 1)}${target}`);
    const put = await callJson(services, {
      method: "PUT",
      url: sheetsUrl(id, range, "?valueInputOption=USER_ENTERED"),
      headers: { authorization: `Bearer ${token}` },
      body: { values: [row.map(asTyped)] },
    });
    if (put.status < 400) return { row: target, updatedRange: toText((put.body as { updatedRange?: string }).updatedRange) || range };
    if (put.status !== 400) throw googleError(put, "Google Sheets");
    // Usually: the row is past the end of the grid. Let Google add one.
    const res = await callJson(services, {
      method: "POST",
      url: sheetsUrl(id, sheetRange(sheet, "A1"), ":append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS"),
      headers: { authorization: `Bearer ${token}` },
      body: { values: [row.map(asTyped)] },
    });
    if (res.status >= 400) throw googleError(res, "Google Sheets");
    const updatedRange = toText((res.body as { updates?: { updatedRange?: string } }).updates?.updatedRange);
    const n = Number(/![A-Z]+(\d+)/.exec(updatedRange)?.[1] ?? NaN);
    return { row: Number.isFinite(n) ? n : null, updatedRange };
  };
  const done = (addLocks.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
  addLocks.set(key, done);
  try {
    return await done;
  } finally {
    if (addLocks.get(key) === done) addLocks.delete(key);
  }
}

const sheetsAppend: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const header = await readHeader(services, accessToken, id, p.sheet);
  const pairs = (Array.isArray(p.columns) ? (p.columns as KeyValuePair[]) : []).filter((c) => toText(c.key).trim());
  if (!pairs.length) throw new StepError("Add at least one column");
  // Columns we don't fill stay untouched (null), so formulas in them keep working.
  const row: Array<string | null> = header.map(() => null);
  const values: Json = {};
  const stamped = appendColumnSet(p, header);
  for (const c of pairs) {
    const key = toText(c.key).trim();
    const col = header.findIndex((h) => h.toLowerCase() === key.toLowerCase());
    if (col < 0) throw new StepError(`No column named "${key}". The sheet has: ${header.filter(Boolean).join(", ")}`);
    row[col] = toText(c.value);
    // A new row's first note is dated too ("01-12-26 Ravi: …"), like notes added later.
    if (stamped.has(col) && row[col]!.trim()) row[col] = `${noteStamp(p, services)}${row[col]!.trim()}`;
    values[header[col]!] = row[col];
  }
  const broken = brokenRule(requireRules(p, header), header, row, row.map((v, c) => (v === null ? -1 : c)).filter((c) => c >= 0));
  if (broken) throw new StepError(`Not saved: ${broken}.`);
  const ids = idOptions(p, header);
  const { row: rowNum, updatedRange } = await addRow(services, accessToken, id, p.sheet, row, ids);
  if (ids) values[header[ids.idCol]!] = row[ids.idCol]!;
  await logActivity(services, accessToken, id, p, {
    row: rowNum,
    name: nameOf(header, row),
    key: keyOf(p, header, row),
    change: `Added: ${Object.entries(values).filter(([, v]) => toText(v).trim()).map(([k, v]) => `${k}=${toText(v)}`).join("; ")}`,
  });
  return { updatedRange, row: rowNum, values };
};

/**
 * Changes many rows at once, each found by a key (a Lead ID, or a phone number):
 *   BA-0016 | Assigned To = Kiran | Next Follow-up = 02-12-26
 * One line per row; only the columns given change. One write for all of them.
 */
const sheetsUpdateMany: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const { header, rows } = await readTable(services, accessToken, id, p.sheet);
  const findCol = columnIndex(header, toText(p.findColumn) || "ID");
  const how = toText(p.match) || "equals";
  const lines = toText(p.changes)
    .split(/\r?\n|;(?=\s*[^|=;]+\|)/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[-|\s]+$/.test(l));
  if (!lines.length) throw new StepError("No changes given. One line per row: BA-0016 | Assigned To = Kiran");
  if (lines.length > 300) throw new StepError("At most 300 rows at once");
  const data: Array<{ range: string; values: unknown[][] }> = [];
  const log: ActivityEntry[] = [];
  const done: Json[] = [];
  const problems: string[] = [];
  const seen = new Set<number>();
  const rules = requireRules(p, header);
  for (const line of lines) {
    const [key, ...parts] = line.split("|").map((x) => x.trim());
    let matches = rows.map((cells, i) => ({ cells, row: i + 2 })).filter((r) => key && cellMatches(r.cells[findCol] ?? "", key, how));
    // A shortened name ("Nexora Hospitality" for "Nexora Hospitality (Architect Param)"): use it only if exactly one row contains it.
    if (!matches.length && how === "equals" && key && key.length >= 3) {
      const loose = rows.map((cells, i) => ({ cells, row: i + 2 })).filter((r) => norm(r.cells[findCol] ?? "").includes(norm(key)));
      if (loose.length === 1) matches = loose;
      else if (loose.length > 1) {
        problems.push(`${key}: ${loose.length} rows contain that (rows ${loose.slice(0, 5).map((m) => m.row).join(", ")}); be more exact`);
        continue;
      }
    }
    if (!matches.length) {
      problems.push(`${key}: not found`);
      continue;
    }
    if (matches.length > 1) {
      problems.push(`${key}: ${matches.length} rows match (rows ${matches.map((m) => m.row).join(", ")})`);
      continue;
    }
    const { cells, row } = matches[0]!;
    if (seen.has(row)) {
      problems.push(`${key}: given twice`);
      continue;
    }
    seen.add(row);
    const changes: Array<{ col: number; value: string }> = [];
    for (const part of parts) {
      const eq = part.indexOf("=");
      if (eq < 1) {
        problems.push(`${key}: "${part}" isn't Column = value`);
        continue;
      }
      const name = part.slice(0, eq).trim();
      const col = header.findIndex((h) => h.toLowerCase() === name.toLowerCase());
      if (col < 0) {
        problems.push(`${key}: no column named "${name}"`);
        continue;
      }
      if (col === findCol) continue;
      changes.push({ col, value: part.slice(eq + 1).trim() });
    }
    if (!changes.length) continue; // nothing usable on this line (already listed in problems)
    const appendCols = appendColumnSet(p, header);
    for (let k = changes.length - 1; k >= 0; k--) {
      const ch = changes[k]!;
      if (!appendCols.has(ch.col)) continue;
      const merged = appendTo(cells[ch.col] ?? "", ch.value, noteStamp(p, services));
      if (merged === null) changes.splice(k, 1);
      else ch.value = merged;
    }
    const real = changes.filter((c) => (cells[c.col] ?? "") !== c.value);
    if (!real.length) {
      done.push({ key, row, action: "unchanged" });
      continue;
    }
    const after = [...cells];
    for (const c of real) after[c.col] = c.value;
    const broken = brokenRule(rules, header, after, real.map((c) => c.col));
    if (broken) {
      problems.push(`${key}: not saved, ${broken}`);
      continue;
    }
    for (const c of real) data.push({ range: sheetRange(p.sheet, `${columnLetter(c.col)}${row}`), values: [[asTyped(c.value)]] });
    log.push({ row, name: nameOf(header, cells), key: keyOf(p, header, cells), change: real.map((c) => changeText(header[c.col]!, cells[c.col] ?? "", c.value)).join("; ") });
    done.push({ key, row, action: "updated", changed: Object.fromEntries(real.map((c) => [header[c.col]!, c.value])) });
  }
  if (data.length) {
    const res = await callJson(services, {
      method: "POST",
      url: `https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchUpdate`,
      headers: { authorization: `Bearer ${accessToken}` },
      body: { valueInputOption: "USER_ENTERED", data },
    });
    if (res.status >= 400) throw googleError(res, "Google Sheets");
    await logActivity(services, accessToken, id, p, log);
  }
  return {
    updated: done.filter((d) => d.action === "updated").length,
    unchanged: done.filter((d) => d.action === "unchanged").length,
    problems,
    rows: done,
  };
};

/**
 * Removes a row, or strikes it through (or back), found by its number. With a check value
 * (e.g. the person's phone), the row must still hold it: rows move when others are added or removed.
 */
const sheetsRowAction: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const what = toText(p.action) || "strike";
  if (!["delete", "strike", "unstrike"].includes(what)) throw new StepError(`Unknown row action "${what}"`);
  const rowNumber = Math.floor(toNumber(p.rowNumber, "Row number"));
  if (rowNumber < 2) throw new StepError("Row 1 is the header row. Use 2 or higher.");
  const { header, rows } = await readTableUncached(services, accessToken, id, p.sheet, Math.max(rowNumber, 2));
  const cells = rows[rowNumber - 2];
  if (!cells || !cells.some((c) => c.trim())) throw new StepError(`Row ${rowNumber} is empty`);
  const checkValue = toText(p.checkValue).trim();
  if (checkValue) {
    const col = toText(p.checkColumn).trim() ? columnIndex(header, toText(p.checkColumn)) : -1;
    const how = toText(p.match) || "phone";
    const hit = col >= 0 ? cellMatches(cells[col] ?? "", checkValue, how) : cells.some((c) => cellMatches(c, checkValue, how));
    if (!hit) throw new StepError(`Row ${rowNumber} doesn't have "${checkValue}" any more (rows may have moved). Search again for the right row.`);
  }
  const meta = await callJson(services, { method: "GET", url: `https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=sheets.properties(sheetId,title)`, headers: { authorization: `Bearer ${accessToken}` } });
  if (meta.status >= 400) throw googleError(meta, "Google Sheets");
  const tab = toText(p.sheet).trim() || "Sheet1";
  const sheetId = ((meta.body as { sheets?: Array<{ properties: { sheetId: number; title: string } }> }).sheets ?? []).find((s) => s.properties.title === tab)?.properties.sheetId;
  if (sheetId === undefined) throw new StepError(`No tab named "${tab}"`);
  const range = { sheetId, startRowIndex: rowNumber - 1, endRowIndex: rowNumber };
  const request =
    what === "delete"
      ? { deleteDimension: { range: { sheetId, dimension: "ROWS", startIndex: rowNumber - 1, endIndex: rowNumber } } }
      : {
          repeatCell: {
            range: { ...range, startColumnIndex: 0, endColumnIndex: Math.max(1, header.length) },
            cell: { userEnteredFormat: { textFormat: { strikethrough: what === "strike" } } },
            fields: "userEnteredFormat.textFormat.strikethrough",
          },
        };
  const res = await callJson(services, { method: "POST", url: `https://sheets.googleapis.com/v4/spreadsheets/${id}:batchUpdate`, headers: { authorization: `Bearer ${accessToken}` }, body: { requests: [request] } });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
  const name = nameOf(header, cells);
  await logActivity(services, accessToken, id, p, { row: rowNumber, name, key: keyOf(p, header, cells), change: what === "delete" ? `Removed the row: ${cells.filter((c) => c.trim()).join(" | ").slice(0, 300)}` : what === "strike" ? "Struck through" : "Strike-through removed" });
  return { action: what, row: rowNumber, name, ...rowObject(header, cells, rowNumber) };
};

/** Fills empty cells of one column with a value (e.g. Status = New), only in rows that have something in another column. */
const sheetsFillEmpty: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const value = toText(p.value);
  const idPrefix = toText(p.idPrefix);
  if (!value.trim() && !idPrefix.trim()) throw new StepError("Give the value to fill in (or an ID prefix to number the rows)");
  const { header, rows } = await readTable(services, accessToken, id, p.sheet);
  const col = columnIndex(header, toText(p.column));
  const when = toText(p.whenColumn).trim() ? columnIndex(header, toText(p.whenColumn)) : -1;
  const targets = rows
    .map((cells, i) => ({ cells, row: i + 2 }))
    .filter((r) => !(r.cells[col] ?? "").trim() && (when >= 0 ? (r.cells[when] ?? "").trim() : r.cells.some((c) => c.trim())));
  // With an ID prefix each row gets the next ID (BA-0162, BA-0163 …) instead of one value.
  const seen = rows.map((r) => [...r]);
  const values = targets.map((t) => {
    if (!idPrefix.trim()) return value;
    const next = nextId(seen, col, idPrefix);
    seen[t.row - 2]![col] = next;
    return next;
  });
  // Only the rows filled now (new rows getting their ID) can also get other cells filled where empty:
  // "Added On = {today}" and "Added By = Typed in the sheet". Old rows are never touched.
  const also = toText(p.fillAlso)
    .split(/\r?\n|;/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = /^(.+?)=(.*)$/.exec(l);
      if (!m) throw new StepError(`"${l}" isn't like: Added On = {today}`);
      const v = m[2]!.trim();
      return { col: columnIndex(header, m[1]!.trim()), value: /^\{today\}$/i.test(v) ? localStamp(services.now()).slice(0, 8) : v };
    })
    .filter((a) => a.col !== col && a.value);
  if (targets.length) {
    const extra = targets.map((t) => also.filter((a) => !(t.cells[a.col] ?? "").trim()));
    const res = await callJson(services, {
      method: "POST",
      url: `https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchUpdate`,
      headers: { authorization: `Bearer ${accessToken}` },
      body: {
        valueInputOption: "USER_ENTERED",
        data: targets.flatMap((t, i) => [
          { range: sheetRange(p.sheet, `${columnLetter(col)}${t.row}`), values: [[asTyped(values[i]!)]] },
          ...extra[i]!.map((a) => ({ range: sheetRange(p.sheet, `${columnLetter(a.col)}${t.row}`), values: [[asTyped(a.value)]] })),
        ]),
      },
    });
    if (res.status >= 400) throw googleError(res, "Google Sheets");
    await logActivity(
      services,
      accessToken,
      id,
      p,
      targets.map((t, i) => ({
        row: t.row,
        name: nameOf(header, t.cells),
        key: keyName(p).toLowerCase() === header[col]!.trim().toLowerCase() ? toText(values[i]) : keyOf(p, header, t.cells),
        change: [`${header[col]}: (empty) -> ${values[i]}`, ...extra[i]!.map((a) => `${header[a.col]}: (empty) -> ${a.value}`)].join("; "),
      })),
    );
  }
  return { filled: targets.length, rows: targets.map((t) => t.row), names: targets.map((t) => nameOf(header, t.cells)), values };
};

const sheetsRead: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const limit = Math.min(5000, Math.max(1, Math.floor(toNumber(p.limit ?? 100, "Max rows"))));
  const res = await callJson(services, {
    method: "GET",
    url: sheetsUrl(id, sheetRange(p.sheet, `A1:ZZ${limit + 1}`)),
    headers: { authorization: `Bearer ${accessToken}` },
  });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
  const [head = [], ...rows] = (res.body as { values?: unknown[][] }).values ?? [];
  const header = head.map((h) => toText(h).trim());
  if (!header.some(Boolean)) throw new StepError("The sheet's first row needs column names");
  return rows.map((r, i) => {
    const out: Json = { row: i + 2 };
    header.forEach((h, c) => {
      if (h) out[h] = r[c] ?? "";
    });
    return out;
  });
};

/** All rows as {row, header->value}, read once per step. */
export async function readTable(services: EngineServices, token: string | undefined, id: string, sheet: unknown, limit = 5000): Promise<{ header: string[]; rows: string[][] }> {
  const key = `table|${id}|${toText(sheet)}|${limit}`;
  const hit = services.readCache?.get(key) as { header: string[]; rows: string[][] } | undefined;
  if (hit) return { header: [...hit.header], rows: hit.rows.map((r) => [...r]) };
  const table = await readTableUncached(services, token, id, sheet, limit);
  services.readCache?.set(key, table);
  return { header: [...table.header], rows: table.rows.map((r) => [...r]) };
}

async function readTableUncached(services: EngineServices, token: string | undefined, id: string, sheet: unknown, limit: number) {
  const res = await callJson(services, { method: "GET", url: sheetsUrl(id, sheetRange(sheet, `A1:ZZ${limit + 1}`)), headers: { authorization: `Bearer ${token}` } });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
  const [head = [], ...rows] = (res.body as { values?: unknown[][] }).values ?? [];
  const header = head.map((h) => toText(h).trim());
  if (!header.some(Boolean)) throw new StepError("The sheet's first row needs column names");
  return { header, rows: rows.map((r) => header.map((_, c) => toText(r[c] ?? ""))) };
}

function columnIndex(header: string[], name: string): number {
  const key = name.trim().toLowerCase();
  const col = header.findIndex((h) => h.toLowerCase() === key);
  if (col < 0) throw new StepError(`No column named "${name.trim()}". The sheet has: ${header.filter(Boolean).join(", ")}`);
  return col;
}

/** Column letters for a 0-based index: 0 -> A, 26 -> AA. */
function columnLetter(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const norm = (v: string) => v.trim().toLowerCase().replace(/\s+/g, " ");
const digits = (v: string) => v.replace(/\D/g, "");

/** Compares one cell to what we're looking for. Phone numbers match on their digits, so "+91 98123-45678" finds "9812345678". */
function cellMatches(cell: string, wanted: string, how: string): boolean {
  if (how === "empty") return !cell.trim();
  if (how === "notEmpty") return Boolean(cell.trim());
  if (how === "contains") return norm(cell).includes(norm(wanted));
  if (how === "phone") {
    const b = digits(wanted).replace(/^0+/, "");
    // A cell can hold several numbers ("98000 00105 | 98000 00106"): any of them counts.
    return b.length >= 7 && cell.split(/[|,;/]|\bor\b/i).some((part) => {
      const a = digits(part).replace(/^0+/, "");
      return a.length >= 7 && (a.endsWith(b) || b.endsWith(a));
    });
  }
  return norm(cell) === norm(wanted);
}

function rowObject(header: string[], cells: string[], rowNumber: number): Json {
  const out: Json = { row: rowNumber };
  header.forEach((h, c) => {
    if (h) out[h] = cells[c] ?? "";
  });
  return out;
}

/** "any", "all", "*" or nothing: search every column. */
const ANY_COLUMN = new Set(["", "any", "all", "*", "any column", "everything"]);

/** Every word of `wanted` is somewhere in the row (any order), so "priya architect" finds a row with both words. */
function rowHasWords(cells: string[], wanted: string): boolean {
  const text = norm(cells.join(" \u0001 "));
  const words = norm(wanted).split(" ").filter(Boolean);
  return words.length > 0 && words.every((w) => text.includes(w));
}

const sheetsFind: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const column = toText(p.column).trim();
  const anyColumn = ANY_COLUMN.has(column.toLowerCase());
  const wanted = toText(p.value);
  const how = toText(p.match) || "equals";
  const blankSearch = how === "empty" || how === "notEmpty";
  if (!wanted.trim() && !blankSearch) throw new StepError("The value to find is empty");
  if (how === "empty" && anyColumn) throw new StepError("Pick one column to check for empty cells");
  const limit = Math.min(500, Math.max(1, Math.floor(toNumber(p.limit ?? 50, "Max rows"))));
  // Only some columns in each result (a long list costs less), plus the row and tab.
  const only = toText(p.columns)
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  const trim = (o: Json): Json => (only.length ? Object.fromEntries(Object.entries(o).filter(([k]) => ["found", "tab", "row", "card"].includes(k) || only.includes(k.toLowerCase()))) : o);
  // "cards": each row also comes as a ready card (name, phone, status, dates, notes...), to show people as it is.
  const wantCards = p.cards === true || toText(p.cards) === "true";
  let tz = toText(p.timezone).trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    tz = "UTC";
  }
  const today = todayIn(services.now(), tz);
  const card = (header: string[], cells: string[]): Json => (wantCards ? { card: leadCardText(header, cells, today) } : {});
  // Several tabs at once: "Enquiries, Architect Data". Each row says which tab it's from.
  const tabs = toText(p.sheet).split(",").map((t) => t.trim()).filter(Boolean);
  const many = tabs.length > 1;
  const found: Json[] = [];
  let total = 0; // every match, also the ones past the limit, so counts are right
  // Several tabs: one that's missing (renamed or deleted) is skipped and named, instead of failing the whole search.
  const missing: string[] = [];
  const tableOf = async (tab: unknown) => {
    try {
      return await readTable(services, accessToken, id, tab);
    } catch (err) {
      if (many && /unable to parse range|not found|no tab/i.test((err as Error).message)) {
        if (!missing.includes(String(tab))) missing.push(String(tab));
        return null;
      }
      throw err;
    }
  };
  for (const tab of many ? tabs : [p.sheet]) {
    const table = await tableOf(tab);
    if (!table) continue;
    const { header, rows } = table;
    let col = -1;
    if (!anyColumn) {
      col = header.findIndex((h) => h.toLowerCase() === column.toLowerCase());
      if (col < 0) {
        if (many) continue; // this tab doesn't have that column
        columnIndex(header, column); // throws the helpful "no column named" error
      }
    }
    // "newestFirst": from the bottom of the tab up (a log's latest lines first, so a long history isn't cut at its oldest part).
    const order = rows.map((_, i) => i);
    if (p.newestFirst === true || toText(p.newestFirst) === "true") order.reverse();
    for (const i of order) {
      const cells = rows[i]!;
      const hit = anyColumn
        ? how === "notEmpty"
          ? cells.some((c) => c.trim()) // every row with anything in it
          : how === "phone"
          ? cells.some((c) => cellMatches(c, wanted, "phone"))
          : how === "contains"
            ? rowHasWords(cells, wanted)
            : cells.some((c) => cellMatches(c, wanted, how))
        : cellMatches(cells[col] ?? "", wanted, how);
      if (!hit) continue;
      total++;
      if (found.length < limit) found.push(trim({ found: true, ...(many ? { tab: String(tab) } : {}), ...rowObject(header, cells, i + 2), ...card(header, cells) }));
    }
  }
  // The exact number of matches, so an AI doesn't have to count the list (and when there are more than shown, it says so).
  // Every row carries it (same shape for each item in a workflow).
  for (let i = 0; i < found.length; i++) found[i] = { ...found[i], totalMatches: total };
  if (found[0] && total > found.length) found[0] = { ...found[0], note: `Only the first ${found.length} of ${total} matching rows are listed` };
  if (p.ifNothing === "widen" && how !== "phone" && !blankSearch && found.length < 5) {
    // Few or no hits: also try every column, then spellings that are close (Rajesh / Rajes, Mohit / Mohith).
    // Close spellings are added even when something matched, because a word can match the wrong row
    // (a name inside someone else's address) while the person meant is spelled a bit differently.
    const seenRows = new Set(found.map((f) => `${String(f.tab ?? "")}:${String(f.row)}`));
    for (const pass of anyColumn ? ["close"] : ["words", "close"]) {
      if (pass === "words" && found.length) continue;
      for (const tab of many ? tabs : [p.sheet]) {
        const table = await tableOf(tab);
        if (!table) continue;
        const { header, rows } = table;
        for (let i = 0; i < rows.length && found.length < limit; i++) {
          const key = `${many ? String(tab) : ""}:${i + 2}`;
          if (seenRows.has(key)) continue;
          const cells = rows[i]!;
          if (pass === "words" ? rowHasWords(cells, wanted) : rowHasCloseWords(cells, wanted)) {
            seenRows.add(key);
            found.push({ found: true, ...(pass === "close" ? { closeMatch: true } : {}), ...(many ? { tab: String(tab) } : {}), ...rowObject(header, cells, i + 2), ...card(header, cells) });
          }
        }
      }
    }
  }
  if (missing.length && missing.length === tabs.length) throw new StepError(`None of these tabs exist any more: ${missing.join(", ")}`);
  const note = missing.length ? { missingTabs: `Not searched, the tab isn't there (renamed?): ${missing.join(", ")}` } : {};
  if (found[0] && missing.length) found[0] = { ...found[0], ...note };
  // Always one item at least, so the workflow can branch on "found".
  return found.length ? found : { found: false, row: null, ...note };
};

/** How many single-letter edits turn a into b (stops early past `max`). */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]!);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

/** Every word (3+ letters) has a close spelling in the row: 1 letter off for short words, 2 for long ones. Spaces inside names don't matter. */
function rowHasCloseWords(cells: string[], wanted: string): boolean {
  const simple = (s: string) => norm(s).replace(/[^a-z0-9\u0900-\u097f ]/g, " ");
  const words = simple(wanted).split(" ").filter((w) => w.length >= 3);
  if (!words.length) return false;
  const tokens = simple(cells.join(" ")).split(" ").filter(Boolean);
  // Also pairs of neighbours glued together, so "ram lal" matches "ramlal".
  const all = [...tokens, ...tokens.slice(1).map((t, i) => tokens[i]! + t)];
  const close = (w: string) => all.some((t) => editDistance(w, t, w.length >= 7 ? 2 : 1) <= (w.length >= 7 ? 2 : 1));
  // "ram lal" typed apart still finds "Ramlal".
  const glued = simple(wanted).replace(/ /g, "");
  return words.every(close) || (glued.length >= 5 && close(glued));
}

const sheetsUpdate: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const { header, rows } = await readTable(services, accessToken, id, p.sheet);
  const pairs = (Array.isArray(p.columns) ? (p.columns as KeyValuePair[]) : []).filter((c) => toText(c.key).trim());
  if (!pairs.length) throw new StepError("Add at least one column to change");
  const keepEmpty = p.emptyValues === "keep";
  const changes = pairs
    .map((c) => ({ col: columnIndex(header, toText(c.key)), value: toText(c.value) }))
    // "Leave as it is": an empty value doesn't wipe the cell (handy for AI tools that only change some columns).
    .filter((c) => !keepEmpty || c.value.trim() !== "");

  let rowNumber: number | null = null;
  if (p.findBy === "row") {
    rowNumber = Math.floor(toNumber(p.rowNumber, "Row number"));
    if (rowNumber < 2) throw new StepError("Row 1 is the header row. Use 2 or higher.");
  } else {
    const col = columnIndex(header, toText(p.column));
    const wanted = toText(p.value);
    if (!wanted.trim()) throw new StepError("The value to find is empty");
    const matches = rows.map((cells, i) => ({ cells, row: i + 2 })).filter((r) => cellMatches(r.cells[col] ?? "", wanted, toText(p.match) || "equals"));
    if (matches.length > 1 && p.ifMany === "fail") {
      throw new StepError(`${matches.length} rows match "${wanted}" (rows ${matches.slice(0, 5).map((m) => m.row).join(", ")}). Make the search more specific.`);
    }
    rowNumber = matches[0]?.row ?? null;
    if (rowNumber === null) {
      if (p.ifMissing === "add") {
        const row: Array<string | null> = header.map(() => null);
        row[col] = wanted;
        for (const c of changes) row[c.col] = c.value;
        const brokenNew = brokenRule(requireRules(p, header), header, row, [col, ...changes.map((c) => c.col)]);
        if (brokenNew) throw new StepError(`Not saved: ${brokenNew}.`);
        const { row: addedRow } = await addRow(services, accessToken, id, p.sheet, row, idOptions(p, header));
        const added = addedRow ?? NaN;
        await logActivity(services, accessToken, id, p, { row: Number.isFinite(added) ? added : null, name: nameOf(header, row), key: keyOf(p, header, row), change: `Added: ${changes.map((c) => `${header[c.col]}=${c.value}`).join("; ")}` });
        return { action: "added", ...rowObject(header, row.map((v) => v ?? ""), Number.isFinite(added) ? added : rows.length + 2) };
      }
      if (p.ifMissing === "skip") return { action: "not_found", row: null };
      throw new StepError(`No row where ${header[col]} is "${wanted}"`);
    }
  }

  const before = rows[rowNumber - 2] ?? header.map(() => "");
  const appendCols = appendColumnSet(p, header);
  for (let k = changes.length - 1; k >= 0; k--) {
    const c = changes[k]!;
    if (!appendCols.has(c.col)) continue;
    const merged = appendTo(before[c.col] ?? "", c.value, noteStamp(p, services));
    if (merged === null) changes.splice(k, 1);
    else c.value = merged;
  }
  const ids = idOptions(p, header);
  if (ids && !(before[ids.idCol] ?? "").trim() && before.some((v) => v.trim()) && !changes.some((c) => c.col === ids.idCol)) {
    changes.push({ col: ids.idCol, value: nextId(rows, ids.idCol, ids.idPrefix) });
  }
  if (!changes.length) return { action: "unchanged", changed: {}, ...rowObject(header, before, rowNumber) };
  const planned = [...before];
  for (const c of changes) planned[c.col] = c.value;
  const broken = brokenRule(requireRules(p, header), header, planned, changes.map((c) => c.col));
  if (broken) throw new StepError(`Not saved: ${broken}.`);
  const res = await callJson(services, {
    method: "POST",
    url: `https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchUpdate`,
    headers: { authorization: `Bearer ${accessToken}` },
    body: {
      valueInputOption: "USER_ENTERED",
      data: changes.map((c) => ({ range: sheetRange(p.sheet, `${columnLetter(c.col)}${rowNumber}`), values: [[asTyped(c.value)]] })),
    },
  });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
  const after = [...before];
  for (const c of changes) after[c.col] = c.value;
  const changed = Object.fromEntries(changes.filter((c) => (before[c.col] ?? "") !== c.value).map((c) => [header[c.col]!, { from: before[c.col] ?? "", to: c.value }]));
  await logActivity(services, accessToken, id, p, {
    row: rowNumber,
    name: nameOf(header, after),
    key: keyOf(p, header, after),
    change: Object.entries(changed).map(([k, v]) => changeText(k, v.from, v.to)).join("; "),
  });
  return { action: "updated", changed, ...rowObject(header, after, rowNumber) };
};

// ---------------------------------------------------------------------------
// Task log (a Tasks tab in a Google Sheet)
// ---------------------------------------------------------------------------

const DONE = new Set(["done", "closed", "complete", "completed", "cancelled", "canceled", "finished", "resolved", "won", "lost"]);

/** Columns of a task log, matched loosely so a hand-made sheet works. */
function taskColumns(header: string[]) {
  const find = (...names: string[]) => header.findIndex((h) => names.includes(h.trim().toLowerCase()));
  return {
    id: find("id", "task id", "lead id", "#"),
    task: find("task", "what", "description", "todo"),
    customer: find("customer", "client", "about", "party", "company", "customer name", "client name", "owner name", "lead", "name"),
    assignee: find("assigned to", "assignee", "owner", "who", "employee"),
    phone: find("phone", "assignee phone", "number"),
    status: find("status", "state"),
    due: find("due", "due date", "deadline", "by", "next follow-up", "next follow up", "next followup", "follow-up date", "followup date", "next followup date", "follow up date"),
    createdBy: find("created by", "assigned by", "from"),
    created: find("created", "created at", "date"),
  };
}

/** Long cells (notes kept as "old | older | newest") show only their newest part, shortened. */
function latestPart(v: string, max = 110): string {
  let s = v.trim();
  if (s.length > max && s.includes(" | ")) s = s.slice(s.lastIndexOf(" | ") + 3).trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function cardIcon(column: string): string {
  const c = column.toLowerCase();
  if (/note|remark|comment/.test(c)) return "📝";
  if (/meeting|visit/.test(c)) return "📅";
  if (/quote|amount|price/.test(c)) return "💰";
  if (/call/.test(c)) return "☎️";
  if (/contact/.test(c)) return "🕑";
  if (/location|address|area|sector/.test(c)) return "📍";
  return "•";
}

// ---------------------------------------------------------------------------
// Lead cards: a client's details laid out the same way in every message
// ---------------------------------------------------------------------------

const CLOSED_LEAD = /^(won|lost|not interested|not required right now|closed|cancelled|canceled)$/i;

function rupees(v: string): string {
  const s = v.trim();
  if (!s) return "";
  if (/^\d+(\.\d+)?$/.test(s)) return `Rs ${Number(s).toLocaleString("en-IN")}`;
  return /^(rs|₹)/i.test(s) ? s : `Rs ${s}`;
}

/** Notes kept as "old | older | newest": the newest in full, then the two before it (with how many more there are). */
function noteLines(v: string): string[] {
  const parts = v.split(/\s+\|\s+/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return [];
  const cut = (x: string, n: number) => (x.length > n ? `${x.slice(0, n - 1)}…` : x);
  const lines = [`📝 ${cut(parts.at(-1)!, 260)}`];
  const earlier = parts.slice(0, -1).reverse().slice(0, 2);
  earlier.forEach((x, i) => {
    const more = i === earlier.length - 1 && parts.length > 3 ? ` (+${parts.length - 3} older in the sheet)` : "";
    lines.push(`📝 Earlier: ${cut(x, 160)}${more}`);
  });
  return lines;
}

/** "01-12-26 (Tue), in 2 days" / "overdue 3 days" / "not set". */
function whenLine(value: string, today: string): string {
  const d = dueDay(value);
  if (!d) return value || "not set";
  const diff = dayDiff(today, d);
  const day = new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  return `${value} (${day})${diff > 1 ? `, overdue ${diff} days` : diff === 1 ? ", overdue 1 day" : diff === 0 ? ", today" : diff === -1 ? ", tomorrow" : `, in ${-diff} days`}`;
}

/**
 * How far a plain date is from today: "35 days ago", "yesterday", "today", "in 3 days".
 * Only a bare date (DD-MM-YY or YYYY-MM-DD) counts: "01-12-26 11:00" or "Friday 04-12-26" give null.
 */
export function dateAge(value: string, today: string): string | null {
  const s = value.trim();
  if (!/^(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})$/.test(s)) return null;
  const d = dueDay(s);
  if (!d) return null;
  const n = dayDiff(today, d);
  return n === 0 ? "today" : n === 1 ? "yesterday" : n === -1 ? "tomorrow" : n > 1 ? `${n} days ago` : `in ${-n} days`;
}

/**
 * One person as a short WhatsApp block, laid out the same way everywhere. Leads (Enquiries):
 * name and phone; type, status and who has it; next follow-up, last contacted; newest notes;
 * place, meeting, quote, lost reason, referrer. Scanning contacts and architects get their own
 * layout (role, site, owner, remarks, next step). Columns are found by name; empty lines are left out.
 */
export function leadCardText(header: string[], cells: string[], today: string): string {
  const find = (...names: string[]) => header.findIndex((h) => names.includes(h.trim().toLowerCase()));
  const has = (...names: string[]) => find(...names) >= 0;
  const get = (...names: string[]) => {
    const c = find(...names);
    return c >= 0 ? (cells[c] ?? "").trim() : "";
  };
  const join = (...xs: string[]) => xs.filter(Boolean).join(" · ");
  const lines: string[] = [];
  const add = (icon: string, text: string) => {
    if (text) lines.push(`${icon} ${text}`);
  };

  // RaW Scanning Data: a contact met at a site.
  if (has("designation") && has("mobile number")) {
    lines.push(`*${get("name") || "(no name)"}* · 📞 ${get("mobile number") || "no number"}`);
    add("🏗", join(get("designation"), get("site stage") && `stage: ${get("site stage")}`, get("status")));
    add("📍", join(get("site / project"), get("house number") && `House ${get("house number")}`, get("sector") && !/sector/i.test(get("address")) ? `Sector ${get("sector").replace(/^sector\s*/i, "")}` : "", latestPart(get("address"), 90)));
    if (get("owner name") || get("owner phone")) add("👤", `Owner: ${join(get("owner name"), get("owner phone") && `📞 ${get("owner phone")}`)}`);
    add("🏛", get("architect") && `Architect: ${get("architect")}`);
    lines.push(...noteLines(get("remarks")));
    add("➡️", get("next step") && `Next step: ${get("next step")}`);
    add("🕑", join(get("visited on") && `Visited ${get("visited on")}`, get("added by") && `added by ${get("added by")}`));
    return lines.join("\n");
  }

  // A saved quotation file (Quotations tab).
  if (has("drive file id")) {
    lines.push(`📄 *${get("client", "owner name") || "(no client)"}*${join(get("quote code"), get("type")) ? ` · ${join(get("quote code"), get("type"))}` : ""}`);
    add("💰", join(rupees(get("amount")), get("quote date") && `quoted ${get("quote date")}`, get("saved on") && `saved ${get("saved on")}${get("saved by") ? ` by ${get("saved by")}` : ""}`));
    add("📞", get("phone"));
    add("📝", get("notes"));
    add("🔗", get("drive link"));
    return lines.join("\n");
  }

  // RaW Architect Data: an architect or firm.
  if (has("architect name") || has("firm name")) {
    const name = get("architect name") || get("firm name") || "(no name)";
    lines.push(`*${name}*${get("firm name") && get("architect name") ? ` (${get("firm name")})` : ""} · 📞 ${get("mobile number", "mobile", "phone") || "no number"}`);
    add("🏛", join("Architect", get("meeting status"), get("number of visit") && `${get("number of visit")} visits`));
    if (has("next followup date", "next follow-up")) add("📅", `Next follow-up: ${whenLine(get("next followup date", "next follow-up"), today)}`);
    lines.push(...noteLines(get("remarks")));
    add("📍", join(get("area / city"), latestPart(get("office address"), 90)));
    add("🏗", join(get("projects name") && `Projects: ${get("projects name")}`, get("site location") && `Site: ${get("site location")}`));
    add("✉️", get("email id"));
    return lines.join("\n");
  }

  // A lead (Enquiries, or any tab shaped like it).
  const name = get("owner name", "name", "customer name", "client name", "contact name", "customer", "client") || "(no name)";
  const phone = get("phone no.", "phone no", "phone", "phone number", "mobile", "mobile number", "contact number");
  const status = get("status", "stage");
  const closed = CLOSED_LEAD.test(status);
  lines.push(`*${name}* · 📞 ${phone || "no number"}`);
  // Every card has the same lines in the same order; an empty field says so ("No notes yet"), so a card
  // never looks cut short. Lines for columns the tab doesn't have are left out.
  const typeCol = has("enquiry type", "type");
  lines.push(join(typeCol ? `🏷 ${get("enquiry type", "type") || "Type not set"}` : "🏷", status || "no status", has("assigned to") ? `👤 ${get("assigned to") || "not assigned"}` : ""));
  const nextCol = find("next follow-up", "next follow up", "next followup", "follow-up date");
  if (nextCol >= 0) add("📅", `Next follow-up: ${closed ? "none (closed)" : whenLine(get("next follow-up", "next follow up", "next followup", "follow-up date"), today)}`);
  const last = get("last contacted");
  const call = get("last call result");
  if (last) add("🕑", `Last contacted: ${join(last, call)}`);
  else if (call) add("🕑", `Last call: ${call}`);
  else if (has("last contacted")) add("🕑", "Last contacted: not recorded");
  const notes = noteLines(get("notes", "note", "remarks", "remark", "comments"));
  lines.push(...(notes.length ? notes : has("notes", "note", "remarks", "remark", "comments") ? ["📝 No notes yet"] : []));
  if (has("location / address", "location", "address")) add("📍", latestPart(get("location / address", "location", "address"), 120) || "Location: not given");
  if (has("meeting / visit")) add("🗓", `Meeting / visit: ${get("meeting / visit") || "none set"}`);
  // An open lead's quote shows how old it is ("21-11-26 (9 days ago)"), so a stale quote stands out.
  const quoteDate = get("quote date");
  const quoteAge = !closed && quoteDate ? dateAge(quoteDate, today) : null;
  const quote = [rupees(get("quote amount")), quoteAge ? `${quoteDate} (${quoteAge})` : quoteDate, get("quote code")].filter(Boolean);
  if (quote.length) add("💰", `Quote: ${quote.join(" · ")}`);
  else if (has("quote amount", "quote date", "quote code")) add("💰", "Quote: none yet");
  if (get("lost reason") || /^(lost|not interested)$/i.test(status)) add("❌", `Lost reason: ${get("lost reason") || "not recorded"}`);
  add("🤝", get("referred by") && `Referred by: ${get("referred by")}`);
  // Where the lead came from and when it was added; the e-mail if there is one.
  const added = get("added on") ? `added ${get("added on")}${get("added by") ? ` by ${get("added by")}` : ""}` : "";
  if (has("source")) add("🗂", join(`Source: ${get("source") || "not recorded"}`, added));
  else add("🗂", added);
  add("✉️", get("e-mail", "email"));
  return lines.join("\n");
}

/**
 * [[card BA-0072]] in a message: replaced by that lead's full card when the message goes out.
 * [[card BA-0072 | Quote is 35 days old, decide now]] adds the point as a last line ("👉 …").
 * A list number right before it ("1. [[card …]]") starts the card's first line.
 */
const CARD_MARKER = /\[\[\s*card\s*:?\s*([^\]|]+?)\s*(?:\|\s*([^\]]*?)\s*)?\]\]/gi;
const NUMBERED_MARKER = /^[ \t]*(\d{1,3}[.)])[ \t]*(\[\[\s*card\b[^\]]*\]\])[ \t]*$/gim;

/** Blank lines kept to one, no trailing spaces, so blocks sit apart evenly. */
function tidySpacing(text: string): string {
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * A safety net for cards: a client named in bold (*Kapil Sharma*) whose card isn't in the message gets it
 * right under that line. Only a name that is exactly one lead's name counts, never the names in skip (the
 * team: a lead can share a team member's name), and each card goes in once.
 */
export async function attachMissingCards(
  text: string,
  where: { credential: unknown; spreadsheetId: unknown; sheet: unknown; timezone?: unknown },
  services: EngineServices,
  skip: string[] = [],
): Promise<string> {
  const BOLD = /\*([^*\n]{2,60})\*/g;
  if (!BOLD.test(text) || !toText(where.spreadsheetId).trim() || !toText(where.credential).trim()) return text;
  const { accessToken } = await account({ credential: where.credential }, "google", services);
  const { header, rows } = await readTable(services, accessToken, spreadsheetIdOf(where.spreadsheetId), toText(where.sheet).trim() || "Enquiries");
  const nameCol = header.findIndex((h) => ["owner name", "name", "customer name", "client name"].includes(h.trim().toLowerCase()));
  if (nameCol < 0) return text;
  let tz = toText(where.timezone).trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    tz = "UTC";
  }
  const today = todayIn(services.now(), tz);
  const byName = new Map<string, string[][]>();
  for (const r of rows) {
    const n = norm((r[nameCol] ?? "").trim());
    if (n) byName.set(n, [...(byName.get(n) ?? []), r]);
  }
  const skipSet = new Set(skip.map((s) => norm(s)).filter(Boolean));
  const done = new Set<string>();
  const out: string[] = [];
  for (const line of text.split("\n")) {
    out.push(line);
    for (const m of line.matchAll(/\*([^*\n]{2,60})\*/g)) {
      const n = norm(m[1]!.trim());
      if (done.has(n) || skipSet.has(n)) continue;
      const hits = byName.get(n);
      if (!hits || hits.length !== 1) continue;
      done.add(n);
      const card = leadCardText(header, hits[0]!, today);
      // Already there (the card itself, or this line is a card's first line): nothing to add.
      if (text.includes(card.split("\n")[0]!) || /· 📞/.test(line)) continue;
      out.push("", card, "");
    }
  }
  return tidySpacing(out.join("\n"));
}

/**
 * Card markers ([[card BA-0072]], or a name or phone) become the lead's card from the sheet, set apart by
 * blank lines. Each lead's card appears once per message; a marker that matches no lead (or several) is
 * dropped, so a message is never held up by it. Without a sheet to read, the markers are just taken out.
 */
export async function expandCardMarkers(
  text: string,
  where: { credential: unknown; spreadsheetId: unknown; sheet: unknown; timezone?: unknown },
  services: EngineServices,
): Promise<{ text: string; cards: string[]; dropped: string[] }> {
  const keys = [...new Set([...text.matchAll(CARD_MARKER)].map((m) => m[1]!.trim()))];
  if (!keys.length) return { text, cards: [], dropped: [] };
  if (!toText(where.spreadsheetId).trim() || !toText(where.credential).trim()) return { text: tidySpacing(text.replace(CARD_MARKER, "")), cards: [], dropped: keys };
  const found = await leadCards(where, services, keys);
  const byKey = new Map(found.cards.map((c) => [norm(c.key), c]));
  const used = new Set<number>();
  const cards: string[] = [];
  const card = (k: string, note: string | undefined, number = "") => {
    const c = byKey.get(norm(k.trim()));
    const point = (note ?? "").trim();
    // A lead not found, or already shown in this message: only the point (if any) stays.
    if (!c || used.has(c.row)) return point ? `${number ? `${number} ` : ""}👉 ${point}` : "";
    used.add(c.row);
    cards.push(c.name);
    return `\n\n${number ? `${number} ` : ""}${c.text}${point ? `\n👉 ${point}` : ""}\n\n`;
  };
  const out = text
    .replace(NUMBERED_MARKER, (_m, number: string, marker: string) => marker.replace(CARD_MARKER, (_x, k: string, note?: string) => card(k, note, number)))
    .replace(CARD_MARKER, (_m, k: string, note?: string) => card(k, note));
  return { text: tidySpacing(out), cards, dropped: keys.filter((k) => !byKey.has(norm(k))) };
}

/** "BA-0016, Mohan" or one per line: the leads someone wants details of. */
export function leadList(v: unknown): string[] {
  return [...new Set(toText(v).split(/\r?\n|[,;]/).map((x) => x.trim()).filter(Boolean))];
}

/**
 * Finds leads by Lead ID, name (exact, or a part only one lead has) or phone number and
 * makes a card for each. Anything not found, or matching several leads, is a problem.
 */
export async function leadCards(
  where: { credential: unknown; spreadsheetId: unknown; sheet: unknown; timezone?: unknown },
  services: EngineServices,
  wanted: string[],
): Promise<{ cards: Array<{ key: string; name: string; phone: string; row: number; text: string }>; problems: string[] }> {
  const { accessToken } = await account({ credential: where.credential }, "google", services);
  const id = spreadsheetIdOf(where.spreadsheetId);
  const sheet = toText(where.sheet).trim() || "Enquiries";
  const { header, rows } = await readTable(services, accessToken, id, sheet);
  const find = (...names: string[]) => header.findIndex((h) => names.includes(h.trim().toLowerCase()));
  const idCol = find("lead id", "id");
  const nameCol = find("owner name", "name", "customer name", "client name", "contact name");
  const phoneCol = find("phone no.", "phone no", "phone", "phone number", "mobile", "owner phone");
  let tz = toText(where.timezone).trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    tz = "UTC";
  }
  const today = todayIn(services.now(), tz);
  const all = rows.map((cells, i) => ({ cells, row: i + 2 })).filter((r) => r.cells.some((c) => (c ?? "").trim()));
  const at = (r: { cells: string[] }, c: number) => (c >= 0 ? (r.cells[c] ?? "").trim() : "");
  const cards: Array<{ key: string; name: string; phone: string; row: number; text: string }> = [];
  const problems: string[] = [];
  const seen = new Set<number>();
  for (const key of wanted) {
    let hits = idCol >= 0 ? all.filter((r) => norm(at(r, idCol)) === norm(key)) : [];
    if (!hits.length && nameCol >= 0) hits = all.filter((r) => norm(at(r, nameCol)) === norm(key));
    if (!hits.length && phoneCol >= 0 && key.replace(/\D/g, "").length >= 10) hits = all.filter((r) => cellMatches(at(r, phoneCol), key, "phone"));
    if (!hits.length && nameCol >= 0 && key.length >= 3) hits = all.filter((r) => norm(at(r, nameCol)).includes(norm(key)));
    if (!hits.length) {
      problems.push(`"${key}" isn't in ${sheet}`);
      continue;
    }
    if (hits.length > 1) {
      problems.push(`"${key}" matches ${hits.length} leads (${hits.slice(0, 4).map((h) => `${at(h, nameCol)} ${at(h, phoneCol)}`.trim()).join("; ")}): use the Lead ID`);
      continue;
    }
    const hit = hits[0]!;
    if (seen.has(hit.row)) continue;
    seen.add(hit.row);
    cards.push({ key, name: at(hit, nameCol), phone: at(hit, phoneCol), row: hit.row, text: leadCardText(header, hit.cells, today) });
  }
  return { cards, problems };
}

const tasksAdd: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const { header, rows } = await readTable(services, accessToken, id, p.sheet);
  const col = taskColumns(header);
  if (col.task < 0 || col.status < 0) throw new StepError(`The task sheet needs at least Task and Status columns. It has: ${header.filter(Boolean).join(", ")}`);
  const task = toText(p.task).trim();
  if (!task) throw new StepError("What's the task? It's empty.");
  const customer = toText(p.customer).trim();
  const cell = (r: string[], c: number) => (c >= 0 ? (r[c] ?? "").trim() : "");

  // Someone already on it? Same customer (or the same task text if there's no customer), still open.
  if (p.onConflict !== "add") {
    const same = rows
      .map((r, i) => ({ r, row: i + 2 }))
      .filter(({ r }) => !DONE.has(cell(r, col.status).toLowerCase()))
      .find(({ r }) => (customer && col.customer >= 0 ? norm(cell(r, col.customer)) === norm(customer) : norm(cell(r, col.task)) === norm(task)));
    if (same) {
      const who = cell(same.r, col.assignee) || "someone";
      return {
        status: "conflict",
        message: `${who} is already handling ${customer || "that"}${cell(same.r, col.task) ? ` ("${cell(same.r, col.task)}")` : ""}${cell(same.r, col.due) ? `, due ${cell(same.r, col.due)}` : ""}.`,
        existing: {
          row: same.row,
          id: cell(same.r, col.id) || null,
          task: cell(same.r, col.task),
          customer: cell(same.r, col.customer) || null,
          assignedTo: cell(same.r, col.assignee) || null,
          phone: cell(same.r, col.phone) || null,
          status: cell(same.r, col.status),
          due: cell(same.r, col.due) || null,
        },
      };
    }
  }

  const taskId = `T${rows.length + 1}`;
  const now = services.now();
  const row: string[] = header.map(() => "");
  const put = (c: number, v: string) => {
    if (c >= 0) row[c] = v;
  };
  put(col.id, taskId);
  put(col.task, task);
  put(col.customer, customer);
  put(col.assignee, toText(p.assignee).trim());
  put(col.phone, toText(p.assigneePhone).trim());
  put(col.status, toText(p.initialStatus).trim() || "Open");
  put(col.due, toText(p.due).trim());
  put(col.createdBy, toText(p.createdBy).trim());
  put(col.created, now.toISOString().slice(0, 16).replace("T", " "));
  const res = await callJson(services, {
    method: "POST",
    url: sheetsUrl(id, sheetRange(p.sheet, "A1"), ":append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS"),
    headers: { authorization: `Bearer ${accessToken}` },
    body: { values: [row] },
  });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
  const updatedRange = toText((res.body as { updates?: { updatedRange?: string } }).updates?.updatedRange);
  const added = Number(/![A-Z]+(\d+)/.exec(updatedRange)?.[1] ?? NaN);
  return { status: "added", id: taskId, ...rowObject(header, row, Number.isFinite(added) ? added : rows.length + 2) };
};

/** A due date as YYYY-MM-DD, from 2026-11-28, 28/11/2026 (day first), 28-11-2026 or "28 Nov 2026". */
export function dueDay(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(s);
  if (m) {
    const y = m[3]!.length === 2 ? `20${m[3]}` : m[3]!;
    return `${y}-${m[2]!.padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
  }
  const t = Date.parse(s);
  if (Number.isNaN(t)) return null;
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Today in a time zone, as YYYY-MM-DD. */
function todayIn(now: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

/** Column picked by name in the step, or the one found automatically. */
function pickColumn(header: string[], name: unknown, auto: number): number {
  const n = toText(name).trim();
  return n ? columnIndex(header, n) : auto;
}

/** Name -> phone from a team tab (Name and Phone columns), for nudging people whose sheet has no phone column. */
async function teamPhones(services: EngineServices, token: string | undefined, id: string, sheet: string): Promise<Map<string, string>> {
  const { header, rows } = await readTable(services, token, id, sheet);
  const find = (...names: string[]) => header.findIndex((h) => names.includes(h.trim().toLowerCase()));
  const name = find("name", "person", "employee", "staff");
  const phone = find("phone", "phone no.", "phone no", "phone number", "mobile", "mobile number", "whatsapp", "number");
  if (name < 0 || phone < 0) throw new StepError(`The "${sheet}" tab needs Name and Phone columns. It has: ${header.filter(Boolean).join(", ")}`);
  return new Map(rows.filter((r) => r[name]?.trim() && r[phone]?.trim()).map((r) => [norm(r[name]!), r[phone]!.trim()]));
}

const DEFAULT_CLOSED = "Done, Closed, Completed, Cancelled, Won, Lost";

type DayRange = { lo: number; hi: number };

/** "1-3", "1+", "0" or several ("90-96, 180-186") as day ranges; null when empty. */
function dayRanges(v: unknown): DayRange[] | null {
  const s = toText(v).trim();
  if (!s) return null;
  return s.split(",").map((part) => {
    const m = /^\s*(\d+)\s*(?:-\s*(\d+)|(\+))?\s*$/.exec(part);
    if (!m) throw new StepError(`"${s}" isn't a range of days like 1-3, 1+ or 90-96, 180-186`);
    const lo = Number(m[1]);
    return { lo, hi: m[3] ? Infinity : m[2] !== undefined ? Number(m[2]) : lo };
  });
}

const inRanges = (days: number, ranges: DayRange[]) => ranges.some((r) => days >= r.lo && days <= r.hi);

type RowCondition = { col: number; op: "=" | "!=" | "~" | "!~"; values: string[] };

/**
 * Conditions on a row, one per line, all must hold: "Status = Won, Lost" (one of these), "Status != Won",
 * "Remarks ~ Lost:" (contains), "Remarks !~ Lost:" (doesn't contain), "(empty)" for an empty cell.
 * "||" between conditions on one line: either will do ("Status = Not required right now || Lost Reason = Project on hold").
 */
function rowConditions(text: string, header: string[]): RowCondition[][] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) =>
      line.split("||").map((part) => {
        const m = /^(.+?)\s*(!~|!=|~|=)\s*(.*)$/.exec(part.trim());
        if (!m) throw new StepError(`"${part.trim()}" isn't a condition like: Status = Won, or Remarks ~ Lost:`);
        const op = m[2] as RowCondition["op"];
        const raw = op === "=" || op === "!=" ? m[3]!.split(",") : [m[3]!];
        return { col: columnIndex(header, m[1]!.trim()), op, values: raw.map((v) => (v.trim() === "(empty)" ? "" : norm(v))) };
      }),
    );
}

function meetsConditions(conditions: RowCondition[][], cells: string[]): boolean {
  return conditions.every((any) =>
    any.some((c) => {
      const v = norm(cells[c.col] ?? "");
      if (c.op === "=") return c.values.includes(v);
      if (c.op === "!=") return !c.values.includes(v);
      const has = c.values[0] ? v.includes(c.values[0]) : !v;
      return c.op === "~" ? has : !has;
    }),
  );
}

/**
 * When each row's column (Status) last changed to one of the values (Won), from the activity log:
 * lines like "Status: Negotiation -> Won" with the row's ID in the log's ID column. ID -> YYYY-MM-DD.
 */
async function changeDays(services: EngineServices, token: string | undefined, id: string, p: Json, header: string[], idCol: number, to: string): Promise<Map<string, string>> {
  if (idCol < 0) throw new StepError("To see when a row changed, the tab needs an ID column (like Lead ID)");
  const logTab = toText(p.changesSheet).trim() || "Activity";
  const log = await readTable(services, token, id, logTab, 20_000);
  const lc = (n: string) => log.header.findIndex((h) => h.trim().toLowerCase() === n.toLowerCase());
  const whenC = lc("when");
  const changeC = lc("change");
  const keyC = lc(header[idCol]!.trim());
  if (whenC < 0 || changeC < 0 || keyC < 0) throw new StepError(`The "${logTab}" tab needs When, Change and ${header[idCol]} columns`);
  const field = norm(toText(p.changedColumn).trim() || "Status");
  const wanted = new Set(to.split(",").map((v) => norm(v)).filter(Boolean));
  const out = new Map<string, string>();
  for (const r of log.rows) {
    const key = (r[keyC] ?? "").trim();
    if (!key) continue;
    for (const part of (r[changeC] ?? "").split(/;\s+(?=[^;:]{1,40}:)/)) {
      const m = /^\s*([^:]+):\s*.*?->\s*(.*?)\s*$/.exec(part);
      if (!m || norm(m[1]!) !== field || !wanted.has(norm(m[2]!))) continue;
      const day = dueDay((r[whenC] ?? "").trim().slice(0, 8));
      if (day && day > (out.get(key) ?? "")) out.set(key, day);
    }
  }
  return out;
}

const tasksDue: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const { header, rows } = await readTable(services, accessToken, id, p.sheet);
  const found = taskColumns(header);
  const find = (...names: string[]) => header.findIndex((h) => names.includes(h.trim().toLowerCase()));
  const col = {
    ...found,
    task: pickColumn(header, p.taskColumn, found.task),
    customer: pickColumn(header, p.nameColumn, found.customer),
    due: pickColumn(header, p.dueColumn, found.due),
    assignee: pickColumn(header, p.assigneeColumn, found.assignee),
    status: pickColumn(header, p.statusColumn, found.status),
    customerPhone: find("phone no.", "phone no", "phone number", "mobile", "mobile number", "customer phone", "contact number", "contact"),
    notes: find("notes", "note", "remarks", "remark", "comments", "comment"),
  };
  // A list of everything open (like a tab of raw contacts) doesn't need a due date column.
  const which = toText(p.which) || "due";
  if ((col.task < 0 && col.customer < 0) || col.status < 0 || (col.due < 0 && which !== "open")) {
    throw new StepError(`Couldn't tell which columns hold the task (or name), status and due date. Pick them in the step. The sheet has: ${header.filter(Boolean).join(", ")}`);
  }
  const closed = new Set(
    (toText(p.closedStatuses).trim() || DEFAULT_CLOSED)
      .split(/[,\n]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const only = new Set(
    toText(p.onlyStatuses)
      .split(/[,\n]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const teamTab = toText(p.phonesFrom).trim();
  const phones = teamTab ? await teamPhones(services, accessToken, id, teamTab) : null;
  let tz = toText(p.timezone).trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new StepError(`"${tz}" isn't a time zone. Use one like Asia/Kolkata.`);
  }
  const today = todayIn(services.now(), tz);
  const ahead = Math.max(0, Math.floor(toNumber(p.daysAhead ?? 0, "Days ahead")));
  const who = norm(toText(p.assignee));
  const cell = (r: string[], c: number) => (c >= 0 ? (r[c] ?? "").trim() : "");

  // Extra columns to show with each task ("Meeting / Visit, Last Call Result").
  const extra = toText(p.extraColumns)
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean)
    .map((n) => ({ name: header[columnIndex(header, n)]!, c: columnIndex(header, n) }));
  // Shown as "(empty)" instead of left out, so an AI step reading the list can't miss a missing amount or date.
  const showEmpty = p.showEmptyColumns === true || toText(p.showEmptyColumns) === "true";
  // Only rows where these columns are empty, e.g. Last Contacted: leads nobody has called yet.
  const mustBeEmpty = toText(p.onlyEmptyColumns)
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean)
    .map((n) => columnIndex(header, n));
  // Only rows added so many days ago, by a date column like Added On: "1-3" (yesterday up to 3 days ago), "1+" (yesterday or earlier), "0" (today),
  // or several ranges ("90-96, 180-186"). Several columns ("Last Contacted, Added On"): the first one with a date counts.
  const addedRanges = dayRanges(p.addedDaysAgo);
  const addedCols = addedRanges ? (toText(p.addedColumn).trim() || "Added On").split(",").map((n) => columnIndex(header, n.trim())) : [];
  const addedOk = (r: string[]) => {
    if (!addedRanges) return true;
    const d = addedCols.map((c) => dueDay(cell(r, c))).find(Boolean);
    return d ? inRanges(dayDiff(today, d), addedRanges) : false;
  };
  // Only rows meeting conditions on other columns ("Lost Reason = Project on hold", "Remarks !~ Lost:").
  const where = rowConditions(toText(p.onlyWhere), header);
  // Only leads whose Status changed to a value (Won) so many days ago, by the activity log's lines for their ID.
  const changedTo = toText(p.changedTo).trim();
  const changedOn = changedTo ? await changeDays(services, accessToken, id, p, header, col.id, changedTo) : null;
  const changedRanges = changedTo ? (dayRanges(p.changedDaysAgo) ?? [{ lo: 0, hi: Infinity }]) : null;
  const changedLabel = `${changedTo.split(",")[0]!.trim()} on`;
  const tasks = rows
    .map((r, i) => {
      const due = dueDay(cell(r, col.due));
      const overdueDays = due ? dayDiff(today, due) : null;
      const assignedTo = cell(r, col.assignee) || null;
      const task = cell(r, col.task);
      const customer = cell(r, col.customer) || null;
      const changed = changedOn?.get(cell(r, col.id)) ?? null;
      const shown = [
        ...extra.map((x) => [x.name, cell(r, x.c) || (showEmpty ? "(empty)" : "")]),
        ...(changed ? [[changedLabel, `${changed.slice(8, 10)}-${changed.slice(5, 7)}-${changed.slice(2, 4)}`]] : []),
      ].filter(([, v]) => v);
      return {
        row: i + 2,
        id: cell(r, col.id) || null,
        task,
        customer,
        /** The task, or the name when the sheet has no task column (like a leads list). */
        what: task || customer || "",
        assignedTo,
        phone: cell(r, col.phone) || (assignedTo && phones?.get(norm(assignedTo))) || null,
        customerPhone: cell(r, col.customerPhone) || null,
        notes: cell(r, col.notes) || null,
        status: cell(r, col.status),
        due: cell(r, col.due) || null,
        dueDate: due,
        /** Days past due: 0 = due today, negative = still to come, null = no date. */
        overdueDays,
        createdBy: cell(r, col.createdBy) || null,
        ...(extra.length || changed ? { more: Object.fromEntries(shown) } : {}),
        /** The day the change asked for (changedTo) happened, YYYY-MM-DD. */
        ...(changedTo ? { changedOn: changed } : {}),
      };
    })
    .filter((t) => t.what && !closed.has(t.status.toLowerCase()))
    .filter((t) => !only.size || only.has(t.status.toLowerCase()))
    .filter((t) => mustBeEmpty.every((c) => !cell(rows[t.row - 2] ?? [], c)))
    .filter((t) => addedOk(rows[t.row - 2] ?? []))
    .filter((t) => meetsConditions(where, rows[t.row - 2] ?? []))
    .filter((t) => !changedRanges || (t.changedOn ? inRanges(dayDiff(today, t.changedOn), changedRanges) : false))
    .filter((t) => !who || norm(t.assignedTo ?? "") === who)
    .filter((t) => {
      if (which === "open") return true;
      if (t.overdueDays === null) return false;
      if (which === "overdue") return t.overdueDays > 0;
      return t.overdueDays >= -ahead;
    })
    .sort((a, b) => (b.overdueDays ?? -9999) - (a.overdueDays ?? -9999));

  // A plain date among the extras also says how long ago it was ("Quote Date: 26-10-26 (35 days ago)"), so nobody has to work it out.
  const aged = (v: string) => {
    const age = dateAge(v, today);
    return age ? `${v} (${age})` : v;
  };
  const more = (t: (typeof tasks)[number]) => ("more" in t && t.more ? Object.entries(t.more).map(([k, v]) => ` · ${k}: ${aged(String(v))}`).join("") : "");
  const when = (d: number | null) =>
    col.due < 0 ? "" : d === null ? "no due date" : d > 1 ? `${d} days overdue` : d === 1 ? "1 day overdue" : d === 0 ? "due today" : d === -1 ? "due tomorrow" : `due in ${-d} days`;
  const showIds = p.showIds !== false && toText(p.showIds) !== "false";
  const cards = toText(p.layout) === "cards";
  const compactLine = (t: (typeof tasks)[number]) =>
    `• ${t.task || t.customer}${t.task && t.customer ? ` (${t.customer})` : ""}${t.customerPhone ? `, ${t.customerPhone}` : ""}: ${[when(t.overdueDays), t.status].filter(Boolean).join(", ")}${showIds && t.id ? ` [${t.id}]` : ""}${more(t)}`;
  // "cards": one small block per task, easy to read on a phone: name and phone, then when and status, then each extra on its own line.
  const cardLine = (t: (typeof tasks)[number]) => {
    const head = `*${t.task || t.customer}*${t.task && t.customer ? ` (${t.customer})` : ""}${t.customerPhone ? ` · 📞 ${t.customerPhone}` : ""}${showIds && t.id ? ` [${t.id}]` : ""}`;
    const extras = "more" in t && t.more ? Object.entries(t.more).map(([k, v]) => `\n   ${cardIcon(k)} ${k}: ${aged(latestPart(String(v)))}`).join("") : "";
    return `${head}\n   ⏰ ${[when(t.overdueDays), t.status].filter(Boolean).join(" · ")}${extras}`;
  };
  // "leadCards": the same full card the team gets in every other message about a lead.
  const leadLine = (t: (typeof tasks)[number]) => leadCardText(header, rows[t.row - 2] ?? [], today);
  const full = toText(p.layout) === "leadCards";
  const line = full ? leadLine : cards ? cardLine : compactLine;
  if (p.output === "person") {
    const groups = new Map<string, typeof tasks>();
    for (const t of tasks) {
      const k = t.assignedTo ?? "Unassigned";
      groups.set(k, [...(groups.get(k) ?? []), t]);
    }
    const max = Math.max(1, Math.floor(toNumber(p.maxPerPerson ?? 15, "Most per person")));
    const people = [...groups].map(([name, list]) => ({
      assignedTo: name,
      phone: list.find((t) => t.phone)?.phone ?? null,
      count: list.length,
      overdue: list.filter((t) => (t.overdueDays ?? -1) > 0).length,
      dueToday: list.filter((t) => t.overdueDays === 0).length,
      today,
      text: [...list.slice(0, max).map(line), ...(list.length > max ? [`…and ${list.length - max} more`] : [])].join(cards || full ? "\n\n" : "\n"),
      /** The IDs of the tasks in text (at most "most per person"), comma separated: what a message built from this list must show. */
      ids: list.slice(0, max).map((t) => t.id).filter(Boolean).join(", "),
      notShown: Math.max(0, list.length - max),
      /** Only the tasks in text, for a step that rearranges that list. */
      shownTasks: list.slice(0, max),
      tasks: list,
    }));
    return people.length ? people : { none: true, today };
  }
  if (p.output === "summary") {
    const byPerson: Record<string, number> = {};
    for (const t of tasks) byPerson[t.assignedTo ?? "Unassigned"] = (byPerson[t.assignedTo ?? "Unassigned"] ?? 0) + 1;
    const lines = full
      ? tasks.map(leadLine)
      : tasks.map((t) => `• ${t.assignedTo ?? "Unassigned"}: ${t.task || t.customer}${t.task && t.customer ? ` (${t.customer})` : ""}${when(t.overdueDays) ? `, ${when(t.overdueDays)}` : ""}${t.id ? ` [${t.id}]` : ""}${more(t)}`);
    return {
      today,
      // The time it ran ("18:05"), so an AI step can tell the evening run from the morning one.
      time: new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(services.now()),
      count: tasks.length,
      overdue: tasks.filter((t) => (t.overdueDays ?? -1) > 0).length,
      dueToday: tasks.filter((t) => t.overdueDays === 0).length,
      byPerson,
      tasks,
      text: tasks.length ? `${tasks.length} task${tasks.length === 1 ? "" : "s"}:\n${lines.join(full ? "\n\n" : "\n")}` : "Nothing due. All clear.",
    };
  }
  return tasks.length ? tasks.map((t) => ({ ...t, when: when(t.overdueDays) })) : { none: true, today };
};

// ---------------------------------------------------------------------------
// PostgreSQL and SMTP
// ---------------------------------------------------------------------------

const postgresQuery: AppAction = async (p, services) => {
  const cfg = await account(p, "postgres", services);
  const sql = toText(p.query).trim();
  if (!sql) throw new StepError("Query is empty");
  const values = parseJsonParam(p.values, "Values") ?? [];
  if (!Array.isArray(values)) throw new StepError("Values must be a JSON array, e.g. [1, \"text\"]");
  const timeoutMs = Math.min(120, Math.max(1, toNumber(p.timeoutSeconds ?? 30, "Timeout"))) * 1000;
  const res = await integrations(services).sqlQuery(cfg, sql, values, timeoutMs);
  return res.rows.length ? res.rows : { rowCount: res.rowCount, command: res.command };
};

const smtpSend: AppAction = async (p, services) => {
  const cfg = await account(p, "smtp", services);
  const html = toText(p.html).trim();
  return integrations(services).sendMail(cfg, {
    to: addressList(p.to),
    subject: headerSafe(toText(p.subject)),
    text: toText(p.text),
    ...(html ? { html } : {}),
  });
};

// ---------------------------------------------------------------------------
// WhatsApp Cloud API and Google Calendar
// ---------------------------------------------------------------------------

const whatsappSend: AppAction = async (p, services) => {
  const { phoneNumberId, accessToken } = await account(p, "whatsapp", services);
  const to = toText(p.to).replace(/[\s()+-]/g, "");
  if (!/^\d{7,15}$/.test(to)) throw new StepError("Enter the phone number in international format, e.g. +6281234567890");
  let payload: Json;
  if (p.messageType === "template") {
    const name = toText(p.templateName).trim();
    if (!name) throw new StepError("Template name is required");
    const values = (Array.isArray(p.templateValues) ? (p.templateValues as KeyValuePair[]) : []).filter((v) => toText(v.value) !== "");
    payload = {
      type: "template",
      template: {
        name,
        language: { code: toText(p.languageCode) || "en_US" },
        ...(values.length ? { components: [{ type: "body", parameters: values.map((v) => ({ type: "text", text: toText(v.value) })) }] } : {}),
      },
    };
  } else {
    const text = toText(p.text);
    if (!text.trim()) throw new StepError("Text is empty");
    if (text.length > 4096) throw new StepError("WhatsApp messages can be at most 4096 characters");
    payload = { type: "text", text: { body: text, preview_url: true } };
  }
  const res = await callJson(services, {
    method: "POST",
    url: `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneNumberId ?? "")}/messages`,
    headers: { authorization: `Bearer ${accessToken}` },
    body: { messaging_product: "whatsapp", recipient_type: "individual", to, ...payload },
  });
  const b = res.body as { messages?: Array<{ id: string }>; contacts?: Array<{ wa_id: string }>; error?: { message?: string; code?: number } };
  if (res.status >= 400 || !b?.messages?.[0]) {
    const hint = b?.error?.code === 131047 ? " (more than 24 hours since they last wrote: use an approved template)" : "";
    throw new StepError(`WhatsApp: ${b?.error?.message ?? `request failed with status ${res.status}`}${hint}`);
  }
  return { messageId: b.messages[0].id, to: b.contacts?.[0]?.wa_id ?? to };
};

function isoDateTime(v: unknown, label: string): string {
  const s = toText(v).trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.test(s)) {
    throw new StepError(`${label}: use a date and time like 2026-01-15T10:00:00`);
  }
  return s.length === 16 ? `${s}:00` : s;
}

const calendarCreate: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const start = isoDateTime(p.start, "Starts");
  const end = isoDateTime(p.end, "Ends");
  const timeZone = toText(p.timeZone).trim() || "UTC";
  const attendees = toText(p.attendees)
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const a of attendees) if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a)) throw new StepError(`"${a}" is not a valid email address`);
  const calendarId = encodeURIComponent(toText(p.calendarId).trim() || "primary");
  const res = await callJson(services, {
    method: "POST",
    url: `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events${attendees.length ? "?sendUpdates=all" : ""}`,
    headers: { authorization: `Bearer ${accessToken}` },
    body: {
      summary: toText(p.summary),
      description: toText(p.description) || undefined,
      start: { dateTime: start, timeZone },
      end: { dateTime: end, timeZone },
      ...(attendees.length ? { attendees: attendees.map((email) => ({ email })) } : {}),
    },
  });
  if (res.status >= 400) {
    const insufficient = res.status === 403 ? " (reconnect the Google account to grant Calendar access)" : "";
    throw new StepError(`${googleError(res, "Google Calendar").message}${insufficient}`);
  }
  const b = res.body as { id: string; htmlLink: string; status: string; start?: { dateTime?: string } };
  return { id: b.id, htmlLink: b.htmlLink, status: b.status, start: b.start?.dateTime ?? start };
};

// ---------------------------------------------------------------------------
// Google Drive (drive.file scope: only files this app created or was given)
// ---------------------------------------------------------------------------

const MAX_DRIVE_TEXT = 5_000_000;
const DRIVE_TYPES: Record<string, string> = {
  text: "text/plain",
  csv: "text/csv",
  json: "application/json",
  markdown: "text/markdown",
  html: "text/html",
};
const GOOGLE_DOC = "application/vnd.google-apps.document";
const DRIVE_FOLDER = "application/vnd.google-apps.folder";
const MAX_DRIVE_FILE = 10 * 1024 * 1024;

/**
 * The folder at "Quotations/BA-0016 Mohan" (inside `base`, or My Drive), made where missing.
 * A part that starts with an ID like BA-0072 also finds a folder that starts with that ID, so a
 * client's folder is found again even if the name is written a bit differently.
 */
async function driveFolderPath(services: EngineServices, token: string | undefined, path: string, base = "root"): Promise<{ id: string; link: string }> {
  let parent = base;
  for (const raw of path.split("/").map((x) => x.trim()).filter(Boolean)) {
    const name = raw.replace(/[\\'"]/g, "");
    const q = (cond: string) => new URLSearchParams({ q: `mimeType='${DRIVE_FOLDER}' and trashed=false and '${parent}' in parents and ${cond}`, fields: "files(id,name)", pageSize: "20" });
    const list = async (cond: string) => {
      const res = await callJson(services, { method: "GET", url: `https://www.googleapis.com/drive/v3/files?${q(cond)}`, headers: { authorization: `Bearer ${token}` } });
      if (res.status >= 400) throw driveFail(res);
      return (res.body as { files?: Array<{ id: string; name: string }> }).files ?? [];
    };
    let hit: { id: string; name: string } | undefined = (await list(`name='${name}'`))[0];
    const tag = /^([A-Za-z]{1,6}-\d{2,})\b/.exec(name)?.[1];
    if (!hit && tag) hit = (await list(`name contains '${tag}'`)).find((f) => f.name.startsWith(tag));
    if (!hit) {
      const res = await callJson(services, {
        method: "POST",
        url: "https://www.googleapis.com/drive/v3/files?fields=id,name",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: { name, mimeType: DRIVE_FOLDER, parents: [parent] },
      });
      if (res.status >= 400) throw driveFail(res);
      hit = res.body as { id: string; name: string };
    }
    parent = hit.id;
  }
  return { id: parent, link: `https://drive.google.com/drive/folders/${parent}` };
}

/** A file's bytes from Drive (base64), with its name and type. */
async function driveDownload(services: EngineServices, token: string | undefined, file: unknown): Promise<{ base64: string; mimetype: string; fileName: string }> {
  const id = driveId(file, "File");
  const auth = { authorization: `Bearer ${token}` };
  const meta = await callJson(services, { method: "GET", url: `https://www.googleapis.com/drive/v3/files/${id}?fields=id,name,mimeType,size`, headers: auth });
  if (meta.status >= 400) throw driveFail(meta);
  const m = meta.body as { name: string; mimeType: string; size?: string };
  if (Number(m.size ?? 0) > MAX_DRIVE_FILE) throw new StepError("That file is larger than 10 MB");
  const res = await services.http({ method: "GET", url: integrations(services).apiUrl(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`), headers: { ...auth, accept: "*/*" }, timeoutMs: 60_000, binary: true });
  if (res.status >= 400) throw driveFail(res);
  return { base64: toText(res.body), mimetype: m.mimeType, fileName: m.name };
}

/** Saves a file someone sent (a WhatsApp media ID) or base64 into a Drive folder path, making the folders it needs. */
const driveSaveFile: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const name = toText(p.fileName).trim().replace(/[\\/]/g, "-");
  if (!name) throw new StepError("Add a file name");
  let base64: string;
  let mimetype = toText(p.mimetype).trim();
  if ((toText(p.fileSource) || "media") === "media") {
    const mediaId = toText(p.mediaId).trim();
    if (!mediaId) throw new StepError("Media ID is empty");
    const m = await integrations(services).whatsappWeb?.readMedia(mediaId);
    if (!m) throw new StepError("That file isn't stored anymore (files are kept for 30 days) or belongs to another workspace");
    base64 = m.base64;
    mimetype ||= m.mimetype;
  } else {
    base64 = toText(p.content).replace(/^data:[^;]+;base64,/, "").replace(/\s/g, "");
    if (!base64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) throw new StepError("The file content isn't base64");
  }
  mimetype ||= "application/octet-stream";
  const size = Math.floor((base64.length * 3) / 4);
  if (size > MAX_DRIVE_FILE) throw new StepError("Files can be at most 10 MB");
  const folder = toText(p.folderPath).trim()
    ? await driveFolderPath(services, accessToken, toText(p.folderPath), toText(p.folder).trim() ? driveId(p.folder, "Folder") : "root")
    : toText(p.folder).trim()
      ? { id: driveId(p.folder, "Folder"), link: "" }
      : null;
  const boundary = `conduit${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const meta = { name, ...(folder ? { parents: [folder.id] } : {}) };
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: ${mimetype}\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64}\r\n--${boundary}--`;
  const res = await services.http({
    method: "POST",
    url: integrations(services).apiUrl("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,webViewLink"),
    headers: { authorization: `Bearer ${accessToken}`, "content-type": `multipart/related; boundary=${boundary}`, accept: "application/json" },
    body,
    timeoutMs: 120_000,
  });
  if (res.status >= 400) throw driveFail(res);
  const b = res.body as { id: string; name: string; mimeType: string; webViewLink?: string };
  return { id: b.id, name: b.name, mimeType: b.mimeType, size, link: b.webViewLink ?? `https://drive.google.com/file/d/${b.id}/view`, folderId: folder?.id ?? null, folderLink: folder?.link || null };
};
const GOOGLE_SHEET = "application/vnd.google-apps.spreadsheet";

/** Accepts a Drive URL (…/d/<id>/…, …/folders/<id>, ?id=<id>) or a bare ID. */
export function driveId(v: unknown, label: string): string {
  const s = toText(v).trim();
  const m = /\/d\/([A-Za-z0-9_-]{10,})/.exec(s) ?? /\/folders\/([A-Za-z0-9_-]{10,})/.exec(s) ?? /[?&]id=([A-Za-z0-9_-]{10,})/.exec(s);
  const id = m?.[1] ?? s;
  if (!/^[A-Za-z0-9_-]{10,}$/.test(id)) throw new StepError(`${label}: paste a Google Drive link or ID`);
  return id;
}

function driveFail(res: HttpResponse): StepError {
  const e = googleError(res, "Google Drive");
  if (res.status === 403 && /insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(JSON.stringify(res.body ?? ""))) {
    return new StepError(`${e.message} (reconnect the Google account to grant Drive access)`);
  }
  if (res.status === 404) return new StepError("Google Drive: file not found. Conduit can only see files it created or that were opened with it.");
  return e;
}

const driveSave: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const name = toText(p.fileName).trim();
  if (!name) throw new StepError("Add a file name");
  const content = toText(p.content);
  if (content.length > MAX_DRIVE_TEXT) throw new StepError("The content is larger than 5 MB");
  const kind = toText(p.fileType) || "text";
  const mime = DRIVE_TYPES[kind];
  if (!mime) throw new StepError(`Unknown file type "${kind}"`);
  const convert = toText(p.convert) || "none";
  if (convert === "sheet" && kind !== "csv") throw new StepError("Only CSV content can be saved as a Google Sheet");
  if (convert === "doc" && !["text", "markdown", "html"].includes(kind)) throw new StepError("Only text, Markdown or HTML can be saved as a Google Doc");
  const meta: Json = { name };
  if (convert === "doc") meta.mimeType = GOOGLE_DOC;
  if (convert === "sheet") meta.mimeType = GOOGLE_SHEET;
  if (toText(p.folder).trim()) meta.parents = [driveId(p.folder, "Folder")];

  const boundary = `conduit${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: ${mime}; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
  const res = await services.http({
    method: "POST",
    url: integrations(services).apiUrl("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,webViewLink"),
    headers: { authorization: `Bearer ${accessToken}`, "content-type": `multipart/related; boundary=${boundary}`, accept: "application/json" },
    body,
    timeoutMs: 60_000,
  });
  if (res.status >= 400) throw driveFail(res);
  const b = res.body as { id: string; name: string; mimeType: string; webViewLink?: string };
  return { id: b.id, name: b.name, mimeType: b.mimeType, link: b.webViewLink ?? `https://drive.google.com/file/d/${b.id}/view` };
};

const driveFind: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const limit = Math.min(Math.max(Math.trunc(toNumber(p.limit ?? 20, "Max files")), 1), 100);
  const name = toText(p.nameContains).trim();
  const q = ["trashed = false", ...(name ? [`name contains '${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`] : [])].join(" and ");
  const qs = new URLSearchParams({ q, pageSize: String(limit), orderBy: "modifiedTime desc", fields: "files(id,name,mimeType,webViewLink,modifiedTime,size)" });
  const res = await callJson(services, { method: "GET", url: `https://www.googleapis.com/drive/v3/files?${qs}`, headers: { authorization: `Bearer ${accessToken}` } });
  if (res.status >= 400) throw driveFail(res);
  const files = (res.body as { files?: Array<Record<string, string>> }).files ?? [];
  return files.map((f) => ({
    id: f.id,
    name: f.name,
    mimeType: f.mimeType,
    link: f.webViewLink ?? `https://drive.google.com/file/d/${f.id}/view`,
    modifiedTime: f.modifiedTime ?? null,
    size: f.size ? Number(f.size) : null,
  }));
};

const driveRead: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = driveId(p.file, "File");
  const auth = { authorization: `Bearer ${accessToken}` };
  const metaRes = await callJson(services, { method: "GET", url: `https://www.googleapis.com/drive/v3/files/${id}?fields=id,name,mimeType,size`, headers: auth });
  if (metaRes.status >= 400) throw driveFail(metaRes);
  const meta = metaRes.body as { id: string; name: string; mimeType: string; size?: string };
  let url: string;
  if (meta.mimeType === GOOGLE_DOC || meta.mimeType === "application/vnd.google-apps.presentation") url = `https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=text/plain`;
  else if (meta.mimeType === GOOGLE_SHEET) url = `https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=text/csv`;
  else if (/^text\/|json|xml|csv|markdown/.test(meta.mimeType)) {
    if (Number(meta.size ?? 0) > MAX_DRIVE_TEXT) throw new StepError("The file is larger than 5 MB");
    url = `https://www.googleapis.com/drive/v3/files/${id}?alt=media`;
  } else throw new StepError(`Only text files, Google Docs and Google Sheets can be read (this file is ${meta.mimeType})`);
  const res = await services.http({ method: "GET", url: integrations(services).apiUrl(url), headers: { ...auth, accept: "*/*" }, timeoutMs: 60_000 });
  if (res.status >= 400) throw driveFail(res);
  const content = typeof res.body === "string" ? res.body : JSON.stringify(res.body);
  if (content.length > MAX_DRIVE_TEXT) throw new StepError("The file is larger than 5 MB");
  return { id: meta.id, name: meta.name, mimeType: meta.mimeType, content };
};


// ---------------------------------------------------------------------------
// Team operations on a sheet: rules as text, an activity log, follow-up questions
// ---------------------------------------------------------------------------

/** A short local time like 26-11-26 14:05 (the sheet's own date style), in the server's time zone. */
function localStamp(d: Date): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return `${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}`;
}

/** Machine-readable local time for "next reminder" (read back by the same server). */
function localIso(d: Date): string {
  const z = new Date(d.getTime() - d.getTimezoneOffset() * 60_000);
  return z.toISOString().slice(0, 16).replace("T", " ");
}
/**
 * Reads a local time back: our own "2026-11-26 15:05", or the way Google Sheets
 * shows a date it recognised ("26/11/2026 15:05:00", "26-11-26 15:05", "11/26/2026 15:05").
 */
export function fromLocalIso(v: string): number | null {
  const s = v.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})/.exec(s);
  if (m) return new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!).getTime();
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})[ ,T]+(\d{1,2}):(\d{2})/.exec(s);
  if (m) {
    let day = +m[1]!;
    let month = +m[2]!;
    // A US-style sheet shows month first; a day can't be over 12, so swap when that's clearly the case.
    if (month > 12 && day <= 12) [day, month] = [month, day];
    const year = m[3]!.length === 2 ? 2000 + +m[3]! : +m[3]!;
    return new Date(year, month - 1, day, +m[4]!, +m[5]!).getTime();
  }
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

/** Appends one row, filling columns by their header names; other columns stay untouched. */
async function appendByHeader(services: EngineServices, token: string | undefined, id: string, sheet: unknown, values: Record<string, string | number> | Array<Record<string, string | number>>) {
  // RAW: written exactly as given, so times and phone numbers (+91…) aren't turned into dates or numbers.
  const header = await readHeader(services, token, id, sheet);
  const list = Array.isArray(values) ? values : [values];
  if (!list.length) return;
  const rows = list.map((v) =>
    header.map((h) => {
      const k = Object.keys(v).find((x) => x.toLowerCase() === h.trim().toLowerCase());
      return k === undefined ? null : v[k]!;
    }),
  );
  if (!rows[0]!.some((v) => v !== null)) throw new StepError(`The "${String(sheet)}" tab needs the columns ${Object.keys(list[0]!).join(", ")}`);
  const res = await callJson(services, {
    method: "POST",
    url: sheetsUrl(id, sheetRange(sheet, "A1"), ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS"),
    headers: { authorization: `Bearer ${token}` },
    body: { values: rows },
  });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
}

/**
 * Writes one line to an activity tab (When, Who, Tab, Row, Name, Change) after a
 * sheet change. Never fails the change itself: a missing tab is just skipped.
 */
type ActivityEntry = { row: number | null; name: string; change: string; key?: string };
/** The column that names a row for good (Lead ID): kept with each log line, so a lead's history holds even when rows move or names change. */
function keyName(p: Json): string {
  return toText(p.idColumn).trim() || toText(p.keyColumn).trim() || "Lead ID";
}
function keyOf(p: Json, header: string[], cells: Array<string | null>): string {
  const want = keyName(p).toLowerCase();
  const c = header.findIndex((h) => h.trim().toLowerCase() === want);
  return c >= 0 ? (cells[c] ?? "").trim() : "";
}
/** "Notes: old -> new", or just the part added ("Notes: + 01-12-26 Ravi: called") when the new text is the old one with more after it. */
function changeText(column: string, was: string, is: string): string {
  if (was && is.startsWith(`${was} | `)) return `${column}: + ${is.slice(was.length + 3)}`;
  return `${column}: ${was || "(empty)"} -> ${is || "(empty)"}`;
}
async function logActivity(services: EngineServices, token: string | undefined, id: string, p: Json, entry: ActivityEntry | ActivityEntry[]) {
  const tab = toText(p.activitySheet).trim();
  const list = (Array.isArray(entry) ? entry : [entry]).filter((e) => e.change);
  if (!tab || !list.length) return;
  try {
    await appendByHeader(
      services,
      token,
      id,
      tab,
      list.map((e) => ({
        When: localStamp(services.now()),
        Who: toText(p.activityBy).trim() || "Bot",
        Tab: toText(p.sheet).trim(),
        Row: e.row ? String(e.row) : "",
        Name: e.name,
        Change: e.change.slice(0, 1000),
        // Written only where the log has this column.
        [keyName(p)]: e.key ?? "",
      })),
    );
  } catch {
    /* the log is a nice-to-have */
  }
}

/** The first cell that looks like a name in a row, for the activity log. */
function nameOf(header: string[], cells: Array<string | null>): string {
  const i = header.findIndex((h) => /name|customer|client|firm/i.test(h) && (cells[header.indexOf(h)] ?? "").trim());
  return i >= 0 ? (cells[i] ?? "").trim() : (cells.find((c) => (c ?? "").trim()) ?? "").trim();
}

const textCache = new Map<string, { at: number; value: Json }>();

/** A whole tab as plain text (rules, notes, a price list), for an AI step's instructions. Kept for a few minutes. */
const sheetsText: AppAction = async (p, services) => {
  const id = spreadsheetIdOf(p.spreadsheetId);
  const key = `${toText(p.credential)}|${id}|${toText(p.sheet)}`;
  const keepMs = Math.max(0, toNumber(p.cacheMinutes ?? 10, "Keep for")) * 60_000;
  const hit = textCache.get(key);
  if (hit && services.now().getTime() - hit.at < keepMs) return hit.value;
  const { accessToken } = await account(p, "google", services);
  let value: Json;
  try {
    const { header, rows } = await readTable(services, accessToken, id, p.sheet, 2000);
    const used = header.map((h, i) => (h.trim() || rows.some((r) => (r[i] ?? "").trim()) ? i : -1)).filter((i) => i >= 0);
    const lines = rows
      .filter((r) => r.some((c) => c.trim()))
      .map((r) => (used.length === 1 ? `- ${r[used[0]!]!.trim()}` : `- ${used.filter((i) => (r[i] ?? "").trim()).map((i) => `${header[i] || `Column ${i + 1}`}: ${r[i]!.trim()}`).join("; ")}`));
    const title = used.length === 1 && header[used[0]!]?.trim() ? `${header[used[0]!]!.trim()}:\n` : "";
    value = { text: lines.length ? `${title}${lines.join("\n")}` : "", lines: lines.length, missing: false };
  } catch (e) {
    if (p.ifMissing !== "empty") throw e;
    value = { text: "", lines: 0, missing: true };
  }
  textCache.set(key, { at: services.now().getTime(), value });
  if (textCache.size > 200) textCache.delete(textCache.keys().next().value!);
  return value;
};

const FU = ["ID", "Asked At", "Person", "Phone", "About", "Question", "Status", "Reminders", "Next Reminder", "Answer"] as const;

function followupColumns(header: string[]) {
  const at = (name: string) => header.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase());
  const col = Object.fromEntries(FU.map((n) => [n, at(n)])) as Record<(typeof FU)[number], number>;
  const missing = FU.filter((n) => col[n] < 0);
  if (missing.length) throw new StepError(`The follow-ups tab needs these columns: ${FU.join(", ")}. Missing: ${missing.join(", ")}`);
  return col;
}

/** Sends one WhatsApp message and puts it in the person's shared memory, so their reply is understood. */
async function sendAndRemember(services: EngineServices, waCredential: string, to: string, text: string, label: string) {
  const w = integrations(services).whatsappWeb;
  if (!w) throw new StepError("WhatsApp (linked phone) isn't available on this server");
  const r = await w.send(waCredential, { to, text });
  const key = r.chatId.split("@")[0]!.split(":")[0]!;
  if (services.memory && key && !r.chatId.endsWith("@g.us")) await services.memory.append(SHARED_MEMORY, key, [{ role: "assistant", text: `[${label}] ${text}` }], 10);
  return r;
}

async function setCells(services: EngineServices, token: string | undefined, id: string, sheet: unknown, row: number, cells: Array<[number, string]>) {
  if (!cells.length) return;
  const res = await callJson(services, {
    method: "POST",
    url: `https://sheets.googleapis.com/v4/spreadsheets/${id}/values:batchUpdate`,
    headers: { authorization: `Bearer ${token}` },
    body: { valueInputOption: "RAW", data: cells.map(([c, v]) => ({ range: sheetRange(sheet, `${columnLetter(c)}${row}`), values: [[v]] })) },
  });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
}

/** "Kiran Sir, Vikas Sir": people who aren't sent tracked questions or reminders. */
function quietSet(v: unknown): Set<string> {
  return new Set(toText(v).split(/[,\n]/).map((x) => norm(x)).filter(Boolean));
}

/** Ask someone a question on WhatsApp and keep track of it until they answer. */
const followupAsk: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const { header, rows } = await readTable(services, accessToken, id, p.sheet);
  const col = followupColumns(header);
  const person = toText(p.person).trim();
  const about = toText(p.about).trim();
  let question = toText(p.question).trim();
  if (!question) throw new StepError("The question is empty");
  if (person && quietSet(p.quietPeople).has(norm(person))) {
    return {
      status: "not_asked",
      person,
      note: `${person} doesn't get tracked questions or reminders. Put this in the report for the owner instead; if the owner asked for it, send it once as a normal message.`,
    };
  }
  const leadsAt = { credential: p.credential, spreadsheetId: p.spreadsheetId, sheet: toText(p.leadsSheet).trim() || "Enquiries", timezone: p.timezone };
  question = (await expandCardMarkers(question, leadsAt, services)).text;
  const wanted = leadList(p.leads);
  if (wanted.length) {
    const found = await leadCards(leadsAt, services, wanted);
    if (found.problems.length) throw new StepError(`Not asked: ${found.problems.join("; ")}`);
    // A lead whose card is already in the question (from a marker) isn't added twice.
    question = [question, ...found.cards.filter((c) => !question.includes(c.text)).map((c) => c.text)].join("\n\n");
  }
  question = hideText(question, p.hidePattern);
  let phone = toText(p.phone).trim();
  if (!phone && person && toText(p.phonesFrom).trim()) phone = (await teamPhones(services, accessToken, id, toText(p.phonesFrom).trim())).get(norm(person)) ?? "";
  if (!phone) throw new StepError(`No phone number for ${person || "that person"}. Add it to the Team tab.`);
  const cell = (r: string[], c: number) => (r[c] ?? "").trim();
  // Already asked about this and still waiting: don't ask twice.
  const open = rows.find((r) => cell(r, col.Status).toLowerCase() === "waiting" && cellMatches(cell(r, col.Phone), phone, "phone") && (!about || norm(cell(r, col.About)) === norm(about)));
  if (open) return { status: "already_waiting", id: cell(open, col.ID), askedAt: cell(open, col["Asked At"]), question: cell(open, col.Question) };
  const waitMin = Math.max(5, toNumber(p.waitMinutes ?? 60, "Wait"));
  const sent = await sendAndRemember(services, toText(p.whatsapp), phone, question, toText(p.label).trim() || "Follow-up question");
  const now = services.now();
  const fid = `F${rows.length + 1}`;
  await appendByHeader(services, accessToken, id, p.sheet, {
    ID: fid,
    "Asked At": localStamp(now),
    Person: person,
    Phone: phone,
    About: about,
    Question: question,
    Status: "Waiting",
    Reminders: "0",
    "Next Reminder": localIso(new Date(now.getTime() + waitMin * 60_000)),
    Answer: "",
  });
  return { status: "asked", id: fid, person, phone, about, messageId: sent.messageId };
};

/** Every so often: re-ask the ones still waiting, and give up (for the owner to see) after a few reminders. */
const followupRemind: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const { header, rows } = await readTable(services, accessToken, id, p.sheet);
  const col = followupColumns(header);
  const max = Math.max(0, Math.floor(toNumber(p.maxReminders ?? 2, "Reminders")));
  const quiet = quietSet(p.quietPeople);
  const waitMin = Math.max(5, toNumber(p.waitMinutes ?? 60, "Wait"));
  const now = services.now();
  const out: Json[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const cell = (c: number) => (r[c] ?? "").trim();
    if (cell(col.Status).toLowerCase() !== "waiting") continue;
    const next = fromLocalIso(cell(col["Next Reminder"]));
    if (next !== null && next > now.getTime()) continue;
    const done = Number(cell(col.Reminders)) || 0;
    const info = { id: cell(col.ID), person: cell(col.Person), phone: cell(col.Phone), about: cell(col.About), question: cell(col.Question), askedAt: cell(col["Asked At"]), reminders: done, row: i + 2 };
    // People who don't get reminders: closed quietly once the wait is over (the reports still show it).
    if (quiet.has(norm(info.person))) {
      await setCells(services, accessToken, id, p.sheet, i + 2, [[col.Status, "No reply"]]);
      out.push({ action: "closed_quietly", ...info });
      continue;
    }
    if (done < max) {
      try {
        await sendAndRemember(services, toText(p.whatsapp), info.phone, hideText(`${toText(p.reminderPrefix).trim() || "Reminder:"} ${info.question}`, p.hidePattern), toText(p.label).trim() || "Follow-up reminder");
      } catch (e) {
        out.push({ action: "failed", error: (e as Error).message, ...info });
        continue;
      }
      await setCells(services, accessToken, id, p.sheet, i + 2, [
        [col.Reminders, String(done + 1)],
        [col["Next Reminder"], localIso(new Date(now.getTime() + waitMin * 60_000))],
      ]);
      out.push({ action: "reminded", ...info, reminders: done + 1 });
    } else {
      await setCells(services, accessToken, id, p.sheet, i + 2, [[col.Status, "No reply"]]);
      out.push({ action: "gave_up", ...info });
    }
  }
  return out.length ? out : { none: true };
};

/** When someone writes in: their open questions count as answered (their message is the answer). */
const followupAnswered: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  let table: { header: string[]; rows: string[][] };
  try {
    table = await readTable(services, accessToken, id, p.sheet);
  } catch (e) {
    if (p.ifMissing === "empty") return { marked: 0, about: [] };
    throw e;
  }
  const col = followupColumns(table.header);
  const phone = toText(p.phone).trim();
  if (!phone) return { marked: 0, about: [] };
  const answer = toText(p.answer).trim().slice(0, 300);
  const about: string[] = [];
  for (let i = 0; i < table.rows.length; i++) {
    const r = table.rows[i]!;
    if ((r[col.Status] ?? "").trim().toLowerCase() !== "waiting" || !cellMatches(r[col.Phone] ?? "", phone, "phone")) continue;
    await setCells(services, accessToken, id, p.sheet, i + 2, [
      [col.Status, "Answered"],
      [col.Answer, answer],
    ]);
    about.push((r[col.About] ?? "").trim() || (r[col.Question] ?? "").trim());
  }
  return { marked: about.length, about };
};

const sameText = (a: string) => a.toLowerCase().replace(/\s+/g, " ").trim();

/** Takes a pattern (e.g. internal IDs like BA-0016) out of a message, tidying the gaps it leaves. */
export function hideText(text: string, pattern: unknown): string {
  const hide = toText(pattern).trim();
  if (!hide) return text;
  let re: RegExp;
  try {
    re = new RegExp(`[ \\t]*(?:${hide})`, "g");
  } catch {
    throw new StepError(`"${hide}" isn't a valid pattern to remove`);
  }
  return text.replace(re, "").replace(/\(\s*\)/g, "").replace(/[ \t]+\n/g, "\n");
}

function sentTime(iso: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(iso))
      .map((x) => [x.type, x.value]),
  );
  return `${p.hour}:${p.minute} on ${p.day}-${p.month}`;
}

/**
 * When a send was held back as already sent: "send again" only counts after that (the person
 * who asked has been told), not as a first try. Kept for a few hours, per number and message.
 */
const heldBack = new Map<string, number>();
const HELD_FOR_MS = 3 * 3_600_000;

/** WhatsApp has no **bold** or # headings: *bold* it is. */
function whatsappMarkup(text: string): string {
  return text.replace(/\*\*([^*\n]+?)\*\*/g, "*$1*").replace(/^#{1,6}[ \t]+(.+)$/gm, "*$1*");
}

/**
 * WhatsApp send, plus: lead cards from the sheet added to the text, internal IDs taken out,
 * and (when asked) no repeats: the same text, or lead details exactly as they went before,
 * to the same person recently comes back as alreadySent instead of going out again.
 */
const whatsappWebSend: AppAction = async (p, services) => {
  const where = { credential: p.cardsCredential, spreadsheetId: p.cardsSpreadsheetId, sheet: p.cardsSheet, timezone: p.timezone };
  // A list an AI step rearranged (grouped by area): it must hold a card marker for every expected lead, once each,
  // and no other lead; otherwise the plain list (fallbackText) goes instead, so nobody's list loses or gains a lead.
  const expected = leadList(p.expectCards).map(norm);
  let usedFallback = false;
  let raw = toText(p.text);
  if (expected.length) {
    const marked = [...raw.matchAll(CARD_MARKER)].map((m) => norm(m[1]!.trim()));
    const ok = marked.length === expected.length && new Set(marked).size === marked.length && marked.every((k) => expected.includes(k));
    if (!ok) {
      if (!toText(p.fallbackText).trim()) throw new StepError("Not sent: the message doesn't show exactly the expected leads, and there's no plain list to send instead");
      raw = toText(p.fallbackText);
      usedFallback = true;
    }
  }
  let text = (await expandCardMarkers(raw, where, services)).text;
  // A client named in bold without a card still gets one (team members' names never do).
  text = await attachMissingCards(text, where, services, toText(p.notLeads).split(","));
  const wanted = leadList(p.leads);
  let cards: Array<{ name: string; text: string }> = [];
  if (wanted.length) {
    const found = await leadCards({ credential: p.cardsCredential, spreadsheetId: p.cardsSpreadsheetId, sheet: p.cardsSheet, timezone: p.timezone }, services, wanted);
    if (found.problems.length) throw new StepError(`Not sent: ${found.problems.join("; ")}`);
    cards = found.cards;
    text = [text.trim(), ...cards.filter((c) => !text.includes(c.text)).map((c) => c.text)].filter(Boolean).join("\n\n");
  }
  text = whatsappMarkup(hideText(text, p.hidePattern));
  const hours = Math.max(0, toNumber(p.skipIfSentHours ?? 0, "Don't repeat within"));
  const recentSent = services.integrations?.whatsappWeb?.recentSent;
  const to = toText(p.to).trim();
  const heldKey = `${toText(p.credential)}|${to.replace(/\D/g, "").slice(-10) || to}|${cards.length ? cards.map((c) => c.name).join(",") : sameText(text).slice(0, 300)}`;
  for (const [k, at] of heldBack) if (Date.now() - at > HELD_FOR_MS) heldBack.delete(k);
  const again = /^(yes|true|1|haan|ha|han)$/i.test(toText(p.sendAgain).trim()) && heldBack.has(heldKey);
  // Files (a quotation PDF) always go: the outbox keeps only the text, so two files with the same caption would look alike.
  if (hours > 0 && !again && recentSent && to && text.trim() && (toText(p.fileSource) || "none") === "none") {
    const earlier = await recentSent(toText(p.credential), to, hours);
    const same = earlier.find((e) => sameText(e.text) === sameText(text));
    const repeats = cards.map((c) => ({ c, at: earlier.find((e) => e.text.includes(c.text))?.at })).filter((x): x is { c: (typeof cards)[number]; at: string } => Boolean(x.at));
    if (same || repeats.length) {
      const all = Boolean(same) || repeats.length === cards.length;
      heldBack.set(heldKey, Date.now());
      return {
        sent: false,
        alreadySent: true,
        sentAt: sentTime(same?.at ?? repeats[0]!.at),
        sameMessage: Boolean(same),
        leadsAlreadySent: repeats.map((x) => ({ name: x.c.name, sentAt: sentTime(x.at) })),
        leadsNotSentBefore: cards.filter((c) => !repeats.some((x) => x.c === c)).map((c) => c.name),
        note: all
          ? "Not sent again: this person already got exactly this then. Tell the person who asked that you already sent it (when, and which leads) and ask if they want it sent again (then send with sendAgain yes)."
          : "Not sent: some of these leads' details already went to this person, unchanged. Tell the person who asked which ones went and when, and ask: send all again (sendAgain yes), or only the new ones (leave the others out of leads)?",
      };
    }
  }
  // A file kept in Google Drive (e.g. a client's quotation): fetched, then sent like any file.
  let file: Json = {};
  if (toText(p.fileSource) === "drive") {
    if (!toText(p.driveFile).trim()) throw new StepError("Which Drive file? Give its ID or link");
    const { accessToken } = await account({ credential: p.driveCredential || p.cardsCredential }, "google", services);
    const f = await driveDownload(services, accessToken, p.driveFile);
    file = { fileSource: "base64", fileBase64: f.base64, fileName: toText(p.fileName).trim() || f.fileName, mimetype: f.mimetype };
  }
  const base = WHATSAPP_WEB_ACTIONS["app.whatsappWeb.send"]!;
  const r = (await base({ ...p, ...file, text }, services)) as Json;
  return { ...r, ...(cards.length ? { leadsSent: cards.map((c) => c.name) } : {}), ...(usedFallback ? { usedFallback: true } : {}) };
};

/** A reminder for later: client cards (markers, or a client named in bold) are put in when it's set. */
const whatsappWebSchedule: AppAction = async (p, services) => {
  const where = { credential: p.cardsCredential, spreadsheetId: p.cardsSpreadsheetId, sheet: p.cardsSheet, timezone: p.timezone };
  let text = (await expandCardMarkers(toText(p.text), where, services)).text;
  text = whatsappMarkup(hideText(await attachMissingCards(text, where, services, toText(p.notLeads).split(",")), p.hidePattern));
  return WHATSAPP_WEB_ACTIONS["app.whatsappWeb.schedule"]!({ ...p, text }, services);
};

/** "A1:M71" as the export's zero-based start and end (end not included). */
function exportBounds(range: string): string {
  const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/i.exec(range.trim());
  if (!m) return "";
  const col = (s: string) => [...s.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
  return `&r1=${Number(m[2]) - 1}&r2=${Number(m[4])}&c1=${col(m[1]!) - 1}&c2=${col(m[3]!)}`;
}

/** A tab as a PDF, laid out the way Google prints it (a dashboard to send as a file). */
const sheetsExportPdf: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const tab = toText(p.sheet).trim();
  if (!tab) throw new StepError("Which tab?");
  const auth = { authorization: `Bearer ${accessToken}` };
  const meta = await callJson(services, { method: "GET", url: `https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=sheets.properties(sheetId,title)`, headers: auth });
  if (meta.status >= 400) throw googleError(meta, "Google Sheets");
  const found = ((meta.body as { sheets?: Array<{ properties: { sheetId: number; title: string } }> }).sheets ?? []).find((s) => s.properties.title.trim().toLowerCase() === tab.toLowerCase());
  if (!found) throw new StepError(`No tab named "${tab}"`);
  const portrait = toText(p.orientation) === "portrait";
  // Fit the width (long tabs run onto more pages), or the whole range onto one page (a dashboard that shouldn't split).
  const fit = toText(p.fit) === "page" ? "scale=4" : "fitw=true";
  const url = `https://docs.google.com/spreadsheets/d/${id}/export?format=pdf&gid=${found.properties.sheetId}&size=A4&portrait=${portrait}&${fit}&gridlines=false&printtitle=false&sheetnames=false&pagenum=UNDEFINED${exportBounds(toText(p.range))}`;
  const res = await services.http({ method: "GET", url: integrations(services).apiUrl(url), headers: { ...auth, accept: "application/pdf" }, timeoutMs: 60_000, binary: true });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
  const base64 = toText(res.body);
  const fileName = toText(p.fileName).trim() || `${found.properties.title}.pdf`;
  return { fileName: /\.pdf$/i.test(fileName) ? fileName : `${fileName}.pdf`, mimetype: "application/pdf", base64, bytes: Math.floor((base64.length * 3) / 4) };
};

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
/** Drive's one-request upload takes files up to 5 MB. */
const MAX_BACKUP = 5 * 1024 * 1024;

/**
 * The whole spreadsheet as an Excel file (every tab, values and formulas) in a Drive folder, made where
 * missing: "<name> 06-12-26.xlsx". Only the newest few backups in that folder are kept; older ones go to
 * Drive's bin (Drive empties it after 30 days), so a mistake can still be undone.
 */
const sheetsBackup: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const auth = { authorization: `Bearer ${accessToken}` };
  const meta = await callJson(services, { method: "GET", url: `https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=properties.title`, headers: auth });
  if (meta.status >= 400) throw googleError(meta, "Google Sheets");
  const title = toText((meta.body as { properties?: { title?: string } }).properties?.title).trim() || "Spreadsheet";
  const res = await services.http({ method: "GET", url: integrations(services).apiUrl(`https://docs.google.com/spreadsheets/d/${id}/export?format=xlsx`), headers: { ...auth, accept: XLSX }, timeoutMs: 120_000, binary: true });
  if (res.status >= 400) throw googleError(res, "Google Sheets");
  const base64 = toText(res.body);
  const size = Math.floor((base64.length * 3) / 4);
  if (!size) throw new StepError("Google sent back an empty file");
  if (size > MAX_BACKUP) throw new StepError(`The spreadsheet is ${(size / 1048576).toFixed(1)} MB as an Excel file; backups can be at most 5 MB`);
  const prefix = (toText(p.fileName).trim() || `${title} backup`).replace(/[\\/]/g, "-").replace(/\.xlsx$/i, "");
  const name = `${prefix} ${localStamp(services.now()).slice(0, 8)}.xlsx`;
  const folder = await driveFolderPath(services, accessToken, toText(p.folderPath).trim() || "Backups");
  const boundary = `conduit${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folder.id] })}\r\n` +
    `--${boundary}\r\nContent-Type: ${XLSX}\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64}\r\n--${boundary}--`;
  const up = await services.http({
    method: "POST",
    url: integrations(services).apiUrl("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink"),
    headers: { ...auth, "content-type": `multipart/related; boundary=${boundary}`, accept: "application/json" },
    body,
    timeoutMs: 120_000,
  });
  if (up.status >= 400) throw driveFail(up);
  const saved = up.body as { id: string; name: string; webViewLink?: string };
  // Keep the newest few: only this app's own backups in that folder (by name), never anything else.
  const keep = Math.min(100, Math.max(1, Math.floor(toNumber(p.keep ?? 8, "Backups to keep"))));
  const esc = prefix.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const qs = new URLSearchParams({ q: `'${folder.id}' in parents and trashed=false and name contains '${esc}'`, orderBy: "createdTime desc", fields: "files(id,name,createdTime)", pageSize: "200" });
  const list = await callJson(services, { method: "GET", url: `https://www.googleapis.com/drive/v3/files?${qs}`, headers: auth });
  if (list.status >= 400) throw driveFail(list);
  const files = ((list.body as { files?: Array<{ id: string; name: string }> }).files ?? []).filter((f) => f.name.startsWith(`${prefix} `) && /\.xlsx$/i.test(f.name));
  const binned: string[] = [];
  for (const f of files.slice(keep)) {
    if (f.id === saved.id) continue;
    const del = await callJson(services, { method: "PATCH", url: `https://www.googleapis.com/drive/v3/files/${f.id}`, headers: auth, body: { trashed: true } });
    if (del.status >= 400) throw driveFail(del);
    binned.push(f.name);
  }
  return {
    name: saved.name,
    id: saved.id,
    link: saved.webViewLink ?? `https://drive.google.com/file/d/${saved.id}/view`,
    bytes: size,
    folderLink: folder.link,
    kept: Math.min(files.length, keep),
    movedToBin: binned,
  };
};

/** "30-11-26 21:05" as "2611302105", so log times compare as text. */
function stampKey(when: string): string {
  const m = /^(\d\d)-(\d\d)-(\d\d) (\d\d):(\d\d)/.exec(when.trim());
  return m ? `${m[3]}${m[2]}${m[1]}${m[4]}${m[5]}` : "";
}

/**
 * Changes typed straight into a tab (not through the bot) go to the activity log too, so a lead's history
 * is complete. Each run compares the tab with the copy kept (in a hidden tab) at the last run, row by row
 * by a key column (Lead ID); columns that work themselves out are skipped, and so is any column of a row
 * the log already has a change for since then (the bot's own edits). The first run only keeps the copy.
 */
const sheetsTrackChanges: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const tab = toText(p.sheet).trim();
  const copyTab = toText(p.copySheet).trim() || `${tab} (last seen)`;
  const logTab = toText(p.activitySheet).trim();
  if (!tab || !logTab) throw new StepError("Pick the tab to watch and the activity log tab");
  const auth = { authorization: `Bearer ${accessToken}` };
  const { header, rows } = await readTableUncached(services, accessToken, id, tab, 20_000);
  const keyCol = columnIndex(header, toText(p.keyColumn).trim() || header[0]!);
  const ignore = new Set(toText(p.ignoreColumns).split(",").map((n) => n.trim().toLowerCase()).filter(Boolean));
  const now = localStamp(services.now());

  // The copy from the last run: row 1 "Seen at | <time>", row 2 the header, then the rows.
  const got = await callJson(services, { method: "GET", url: sheetsUrl(id, sheetRange(copyTab, "A1:ZZ20000")), headers: auth });
  if (got.status === 400 && /Unable to parse range/i.test(JSON.stringify(got.body))) {
    const add = await callJson(services, { method: "POST", url: `https://sheets.googleapis.com/v4/spreadsheets/${id}:batchUpdate`, headers: auth, body: { requests: [{ addSheet: { properties: { title: copyTab, hidden: true } } }] } });
    if (add.status >= 400) throw googleError(add, "Google Sheets");
  } else if (got.status >= 400) throw googleError(got, "Google Sheets");
  const copy = ((got.body as { values?: unknown[][] })?.values ?? []).map((r) => r.map((v) => toText(v)));
  const saveCopy = async () => {
    const clear = await callJson(services, { method: "POST", url: sheetsUrl(id, sheetRange(copyTab, "A1:ZZ20000"), ":clear"), headers: auth, body: {} });
    if (clear.status >= 400) throw googleError(clear, "Google Sheets");
    const put = await callJson(services, { method: "PUT", url: sheetsUrl(id, sheetRange(copyTab, "A1"), "?valueInputOption=RAW"), headers: auth, body: { values: [["Seen at", now], header, ...rows] } });
    if (put.status >= 400) throw googleError(put, "Google Sheets");
  };
  if (copy.length < 2 || copy[0]![0] !== "Seen at") {
    await saveCopy();
    return { started: true, rows: rows.length, changes: 0 };
  }
  const since = stampKey(copy[0]![1] ?? "");
  const oldHeader = copy[1]!;
  const oldKey = oldHeader.findIndex((h) => h.trim().toLowerCase() === header[keyCol]!.trim().toLowerCase());
  const before = new Map<string, { cells: string[]; row: number }>();
  copy.slice(2).forEach((cells, i) => {
    const k = (cells[oldKey] ?? "").trim();
    if (k) before.set(k, { cells, row: i + 2 });
  });

  // What the log already has since the last run: "id:BA-0016|column" (or "row:12|column" for a line without a Lead ID),
  // and "…|*" for a row the bot added. By Lead ID first, so a row that moved (one above it removed) still matches.
  const logged = new Set<string>();
  const log = await readTableUncached(services, accessToken, id, logTab, 20_000);
  const lc = (n: string) => log.header.findIndex((h) => h.trim().toLowerCase() === n);
  const logKey = lc(keyName(p).toLowerCase());
  for (const r of log.rows) {
    if (stampKey(r[lc("when")] ?? "") < since || norm(r[lc("tab")] ?? "") !== norm(tab)) continue;
    const key = logKey >= 0 ? (r[logKey] ?? "").trim() : "";
    const where = key ? `id:${key}` : `row:${(r[lc("row")] ?? "").trim()}`;
    for (const part of (r[lc("change")] ?? "").split(/;\s+(?=[^;:]{1,40}:)/)) {
      const name = part.split(":")[0]!.trim().toLowerCase();
      logged.add(`${where}|${name === "added" ? "*" : name}`);
    }
  }
  const wasLogged = (k: string, row: number, column: string) => logged.has(`id:${k}|${column}`) || logged.has(`row:${row}|${column}`);

  const nameCol = header.findIndex((h) => /^(owner name|name|customer name|client name)$/i.test(h.trim()));
  const entries: ActivityEntry[] = [];
  const seen = new Set<string>();
  rows.forEach((cells, i) => {
    const row = i + 2;
    const k = (cells[keyCol] ?? "").trim();
    if (!k) return;
    seen.add(k);
    const name = nameCol >= 0 ? (cells[nameCol] ?? "").trim() : k;
    const old = before.get(k);
    if (!old) {
      if (wasLogged(k, row, "*")) return;
      const filled = header.map((h, c) => (ignore.has(h.trim().toLowerCase()) || !(cells[c] ?? "").trim() ? "" : `${h}=${cells[c]}`)).filter(Boolean);
      entries.push({ row, name, key: k, change: `Added in the sheet: ${filled.join("; ")}` });
      return;
    }
    const diffs: string[] = [];
    header.forEach((h, c) => {
      const lower = h.trim().toLowerCase();
      if (!lower || ignore.has(lower) || wasLogged(k, row, lower)) return;
      const oc = oldHeader.findIndex((x) => x.trim().toLowerCase() === lower);
      const was = oc >= 0 ? (old.cells[oc] ?? "").trim() : "";
      const is = (cells[c] ?? "").trim();
      if (was !== is) diffs.push(changeText(h, was, is));
    });
    if (diffs.length) entries.push({ row, name, key: k, change: diffs.join("; ") });
  });
  for (const [k, old] of before) {
    if (seen.has(k)) continue;
    const name = nameCol >= 0 ? (old.cells[oldHeader.findIndex((h) => h.trim().toLowerCase() === header[nameCol]!.trim().toLowerCase())] ?? "").trim() : k;
    entries.push({ row: old.row, name, key: k, change: `Removed from the sheet (${header[keyCol]} ${k})` });
  }
  await logActivity(services, accessToken, id, { ...p, sheet: tab, activityBy: toText(p.who).trim() || "Typed in the sheet" }, entries);
  await saveCopy();
  return { changes: entries.length, rows: rows.length, since: copy[0]![1] ?? "" };
};

// ---------------------------------------------------------------------------
// Invoices, quotations, challans, receipts and credit notes as PDF (GST worked out here, not by the AI)
// ---------------------------------------------------------------------------

const INVOICE_LOG_HEAD = ["Number", "Type", "Date", "Client", "Lead ID", "Phone", "Client GSTIN", "Place of Supply", "Taxable", "CGST", "SGST", "IGST", "Total", "Status", "Drive Link", "Drive File ID", "Made By", "Notes"];
/** One invoice number at a time in this process, so two people asking together never get the same number. */
let numberLock: Promise<unknown> = Promise.resolve();

/** A "Setting | Value" tab as a lookup (case-insensitive setting names). */
async function settingsOf(services: EngineServices, token: string | undefined, id: string, tab: string): Promise<(k: string) => string> {
  const { rows } = await readTableUncached(services, token, id, tab, 200);
  const map = new Map(rows.filter((r) => (r[0] ?? "").trim()).map((r) => [norm(r[0]!), (r[1] ?? "").trim()]));
  return (k: string) => map.get(norm(k)) ?? "";
}

/** Uploads a file into a Drive folder (by id); gives back its id and link. */
async function driveUpload(services: EngineServices, token: string | undefined, folderId: string, name: string, mimetype: string, base64: string): Promise<{ id: string; link: string }> {
  const boundary = `conduit${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [folderId] })}\r\n` +
    `--${boundary}\r\nContent-Type: ${mimetype}\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64}\r\n--${boundary}--`;
  const res = await services.http({
    method: "POST",
    url: integrations(services).apiUrl("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink"),
    headers: { authorization: `Bearer ${token}`, "content-type": `multipart/related; boundary=${boundary}`, accept: "application/json" },
    body,
    timeoutMs: 120_000,
  });
  if (res.status >= 400) throw driveFail(res);
  const b = res.body as { id: string; webViewLink?: string };
  return { id: b.id, link: b.webViewLink ?? `https://drive.google.com/file/d/${b.id}/view` };
}

/**
 * A tax invoice, proforma invoice, quotation, delivery challan, payment receipt or credit note as a PDF.
 * The seller's details come from a settings tab; the lines come from whoever asks ("Description | HSN | Qty Unit |
 * Rate | GST% | Disc%"), and every amount (taxable value, CGST and SGST or IGST, round-off, words) is worked out here.
 * A draft has no number and is only sent back. A final one gets the next number of its series for the financial
 * year, is saved to Drive and logged (one row per document, never removed: a cancelled one is marked so).
 * Anything missing comes back as a list to ask for, nothing is made.
 */
const invoiceMake: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const kind: DocKind | null = docKindOf(toText(p.kind));
  if (!kind) throw new StepError("Which document: tax invoice, proforma invoice, quotation, delivery challan, payment receipt or credit note?");
  const info = DOC_KINDS[kind];
  const draft = !/^(no|false|final|0)$/i.test(toText(p.draft).trim());
  const s = await settingsOf(services, accessToken, id, toText(p.settingsSheet).trim() || "Invoice Settings");
  const companyState = stateOf(s("State") || s("GSTIN"));
  const company: Company = {
    name: s("Company Name"),
    address: [s("Address"), s("City and PIN")].filter(Boolean).join(", "),
    stateCode: companyState?.code ?? "",
    gstin: s("GSTIN") || undefined,
    pan: s("PAN") || undefined,
    phone: s("Phone") || undefined,
    email: s("Email") || undefined,
    website: s("Website") || undefined,
    bank: { name: s("Bank Name"), holder: s("Account Name"), account: s("Account Number"), ifsc: s("IFSC"), branch: s("Branch") },
    upi: s("UPI ID") || undefined,
    signatory: s("Signatory") || undefined,
    terms: Object.fromEntries((Object.keys(DOC_KINDS) as DocKind[]).map((k) => [k, s(`Terms: ${DOC_KINDS[k].title.toLowerCase()}`)])),
  };
  if (!company.name || !company.stateCode) throw new StepError("Fill in Company Name and State (or GSTIN) in the Invoice Settings tab first");
  if (!draft && (kind === "tax-invoice" || kind === "credit-note") && !/^yes$/i.test(s("Allow final tax invoices"))) {
    throw new StepError(
      "Final tax invoices and credit notes are switched off (Invoice Settings: Allow final tax invoices = NO) until the owner confirms the numbering with the accountant. A draft or a proforma invoice can be made.",
    );
  }
  const today = localStamp(services.now()).slice(0, 8);
  const party = (pre: string) => ({ name: toText(p[`${pre}Name`]).trim(), address: toText(p[`${pre}Address`]).trim(), phone: toText(p[`${pre}Phone`]).trim(), gstin: toText(p[`${pre}Gstin`]).trim().toUpperCase(), state: toText(p[`${pre}State`]).trim() });
  const shipTo = party("shipTo");
  const amount = toText(p.amount).replace(/[,₹\s]|rs\.?/gi, "");
  const doc: DocIn = {
    kind,
    number: null,
    date: toText(p.date).trim() || today,
    dueDate: toText(p.dueDate).trim() || undefined,
    reference: toText(p.reference).trim() || undefined,
    billTo: party("client"),
    shipTo: shipTo.name ? shipTo : null,
    placeOfSupply: toText(p.placeOfSupply).trim() || undefined,
    items: parseItems(toText(p.items)),
    pricesIncludeGst: /^(yes|true|inclusive|incl)/i.test(toText(p.pricesIncludeGst).trim()),
    notes: toText(p.notes).trim() || undefined,
    validTill: toText(p.validTill).trim() || undefined,
    vehicle: toText(p.vehicle).trim() || undefined,
    reason: toText(p.reason).trim() || undefined,
    against: toText(p.against).trim() || undefined,
    amount: amount && Number.isFinite(Number(amount)) ? Number(amount) : null,
    mode: toText(p.mode).trim() || undefined,
    txnRef: toText(p.txnRef).trim() || undefined,
  };
  const missing = missingFor(doc);
  if (missing.length) {
    return { made: false, missing, note: `Not made yet. Still needed for the ${info.title.toLowerCase()}: ${missing.join("; ")}. Ask for all of it in one message.` };
  }
  const totals = computeDoc(doc, company);
  // The logo, when the settings give one (a link to a PNG or JPG); a logo that can't be fetched is left out.
  const logoUrl = s("Logo URL");
  if (logoUrl) {
    try {
      const r = await services.http({ method: "GET", url: logoUrl, headers: { accept: "image/png,image/jpeg" }, timeoutMs: 15_000, binary: true });
      const b64 = toText(r.body);
      if (r.status < 400 && b64) company.logo = { bytes: Buffer.from(b64, "base64"), type: b64.startsWith("iVBOR") ? "png" : "jpg" };
    } catch {
      company.logo = null;
    }
  }
  const client = doc.billTo.name.replace(/[\\/:*?"<>|]+/g, "-").slice(0, 60);
  const send = async (file: { base64: string; fileName: string }, caption: string) => {
    const to = toText(p.sendTo).trim();
    const cred = toText(p.sendWith).trim();
    if (!to || !cred) return null;
    const w = integrations(services).whatsappWeb;
    if (!w) throw new StepError("WhatsApp (linked phone) isn't available on this server");
    const r = await w.send(cred, { to, text: caption, file: { base64: file.base64, mimetype: "application/pdf", fileName: file.fileName } });
    return { messageId: r.messageId, chatId: r.chatId };
  };
  const summary = {
    kind: info.title,
    date: doc.date,
    client: doc.billTo.name,
    taxable: totals.taxable,
    cgst: totals.cgst,
    sgst: totals.sgst,
    igst: totals.igst,
    roundOff: totals.roundOff,
    total: totals.total,
    totalText: `Rs. ${inr(totals.total)}`,
    words: totals.words,
    placeOfSupply: totals.place ? `${totals.place.name} (${totals.place.code})` : null,
    interState: totals.interState,
  };
  if (draft) {
    const pdf = await renderDocPdf(doc, company, totals, { draft: true });
    const fileName = `DRAFT ${info.title.toLowerCase()} ${client}.pdf`;
    const sent = await send({ base64: pdf.base64, fileName }, toText(p.caption) || `DRAFT ${info.title.toLowerCase()} for ${doc.billTo.name}: Rs. ${inr(totals.total)}. Check it; reply ok to make it final.`);
    return { made: true, draft: true, number: null, fileName, pages: pdf.pages, ...summary, ...(sent ? { sent } : { base64: pdf.base64 }) };
  }
  // Final: one number at a time. The log row goes in last, so a failure before it uses up no number.
  const logTab = toText(p.logSheet).trim() || "Invoices";
  const run = async () => {
    const auth = { authorization: `Bearer ${accessToken}` };
    const got = await callJson(services, { method: "GET", url: sheetsUrl(id, sheetRange(logTab, "A1:A20000")), headers: auth });
    if (got.status === 400 && /Unable to parse range/i.test(JSON.stringify(got.body))) {
      const add = await callJson(services, { method: "POST", url: `https://sheets.googleapis.com/v4/spreadsheets/${id}:batchUpdate`, headers: auth, body: { requests: [{ addSheet: { properties: { title: logTab } } }] } });
      if (add.status >= 400) throw googleError(add, "Google Sheets");
      const put = await callJson(services, { method: "PUT", url: sheetsUrl(id, sheetRange(logTab, "A1"), "?valueInputOption=RAW"), headers: auth, body: { values: [INVOICE_LOG_HEAD] } });
      if (put.status >= 400) throw googleError(put, "Google Sheets");
    } else if (got.status >= 400) throw googleError(got, "Google Sheets");
    const existing = (((got.body as { values?: unknown[][] })?.values ?? []).slice(1)).map((r) => toText(r[0]).trim()).filter(Boolean);
    const prefix = s("Number Prefix") || "INV";
    const number = nextNumber(prefix, kind, doc.date, existing);
    doc.number = number;
    const pdf = await renderDocPdf(doc, company, totals, { draft: false });
    const fileName = `${number.replace(/\//g, "-")} ${client}.pdf`;
    const folder = await driveFolderPath(services, accessToken, `${s("Drive Folder") || "Invoices"}/${financialYear(doc.date)}`);
    const saved = await driveUpload(services, accessToken, folder.id, fileName, "application/pdf", pdf.base64);
    await appendByHeader(services, accessToken, id, logTab, {
      Number: number,
      Type: info.title,
      Date: doc.date,
      Client: doc.billTo.name,
      "Lead ID": toText(p.leadId).trim(),
      Phone: doc.billTo.phone ?? "",
      "Client GSTIN": doc.billTo.gstin ?? "",
      "Place of Supply": summary.placeOfSupply ?? "",
      // Numbers, not text, so the log adds up in the sheet.
      Taxable: totals.taxable,
      CGST: totals.cgst,
      SGST: totals.sgst,
      IGST: totals.igst,
      Total: totals.total,
      Status: "Issued",
      "Drive Link": saved.link,
      "Drive File ID": saved.id,
      "Made By": toText(p.madeBy).trim(),
      Notes: doc.notes ?? "",
    });
    return { number, pdf, fileName, saved };
  };
  const done = numberLock.then(run, run);
  numberLock = done.catch(() => undefined);
  const { number, pdf, fileName, saved } = await done;
  const sent = await send({ base64: pdf.base64, fileName }, toText(p.caption) || `${info.title} ${number} for ${doc.billTo.name}: Rs. ${inr(totals.total)}`);
  return { made: true, draft: false, number, fileName, pages: pdf.pages, link: saved.link, fileId: saved.id, ...summary, ...(sent ? { sent } : {}) };
};

// ---------------------------------------------------------------------------
// Places of the rows (leads, site contacts) on the map: kept in a hidden tab, then "what's near here" and "how far"
// ---------------------------------------------------------------------------

const MAP_HEAD = ["Address", "Latitude", "Longitude", "Precision", "Found As", "Checked On"];
type MapEntry = { point: Point | null; precision: string; foundAs: string; checked: string };

/**
 * Where each tab's rows are: "Enquiries: Location / Address", or several columns joined
 * ("RaW Scanning Data: House number + Site / Project + Sector + Address"), and after " | " conditions
 * a row must meet to count ("Remarks !~ Lost:"). One per line.
 */
function mapSources(v: unknown): Array<{ tab: string; columns: string[]; where: string }> {
  return toText(v)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = /^(.+?):\s*(.+?)(?:\s+\|\s+(.+))?$/.exec(l);
      if (!m) throw new StepError(`"${l}" isn't like: Enquiries: Location / Address`);
      return { tab: m[1]!.trim(), columns: m[2]!.split("+").map((c) => c.trim()).filter(Boolean), where: (m[3] ?? "").split(";").map((x) => x.trim()).filter(Boolean).join("\n") };
    });
}

function addressOf(header: string[], cells: string[], columns: string[]): string {
  const parts = columns.map((c) => (cells[columnIndex(header, c)] ?? "").trim()).filter(Boolean);
  return [...new Set(parts)].join(", ");
}

/** The kept places (hidden tab, made when missing): normalised address -> where it is (null point = not found). Latest line wins. */
async function mapCache(services: EngineServices, token: string | undefined, id: string, tab: string): Promise<Map<string, MapEntry>> {
  const auth = { authorization: `Bearer ${token}` };
  const got = await callJson(services, { method: "GET", url: sheetsUrl(id, sheetRange(tab, "A1:F20000")), headers: auth });
  if (got.status === 400 && /Unable to parse range/i.test(JSON.stringify(got.body))) {
    const add = await callJson(services, { method: "POST", url: `https://sheets.googleapis.com/v4/spreadsheets/${id}:batchUpdate`, headers: auth, body: { requests: [{ addSheet: { properties: { title: tab, hidden: true } } }] } });
    if (add.status >= 400) throw googleError(add, "Google Sheets");
    const put = await callJson(services, { method: "PUT", url: sheetsUrl(id, sheetRange(tab, "A1"), "?valueInputOption=RAW"), headers: auth, body: { values: [MAP_HEAD] } });
    if (put.status >= 400) throw googleError(put, "Google Sheets");
    return new Map();
  }
  if (got.status >= 400) throw googleError(got, "Google Sheets");
  const out = new Map<string, MapEntry>();
  for (const r of ((got.body as { values?: unknown[][] }).values ?? []).slice(1)) {
    const [addr, lat, lng, precision, foundAs, checked] = r.map((x) => toText(x).trim());
    if (!addr) continue;
    const point = lat && lng && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) ? { lat: Number(lat), lng: Number(lng) } : null;
    out.set(norm(addr), { point, precision: precision ?? "", foundAs: foundAs ?? "", checked: checked ?? "" });
  }
  return out;
}

/**
 * Looks up where the rows' addresses are and keeps them in a hidden tab, a few each run (the free map service
 * takes about one lookup a second, and the live assistant shares it): only addresses not looked up yet, and ones
 * not found that many days ago. Nothing in the tabs themselves changes.
 */
const mapsLocateRows: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const sources = mapSources(p.sources);
  if (!sources.length) throw new StepError("Say which tab and column hold the addresses, e.g. Enquiries: Location / Address");
  const cacheTab = toText(p.cacheSheet).trim() || "Map points";
  const near = toText(p.near).trim();
  const retryDays = Math.max(1, Math.floor(toNumber(p.retryDays ?? 30, "Try again after")));
  const budgetMs = Math.min(300, Math.max(5, toNumber(p.maxSeconds ?? 40, "Time per run"))) * 1000;
  const cache = await mapCache(services, accessToken, id, cacheTab);
  const today = todayIn(services.now(), "UTC");
  const todo: string[] = [];
  const seen = new Set<string>();
  let rowsWithAddress = 0;
  for (const s of sources) {
    const { header, rows } = await readTable(services, accessToken, id, s.tab);
    for (const cells of rows) {
      const addr = addressOf(header, cells, s.columns);
      if (!addr) continue;
      rowsWithAddress++;
      const key = norm(addr);
      if (seen.has(key)) continue;
      seen.add(key);
      const e = cache.get(key);
      const checked = e ? dueDay(e.checked) : null;
      if (!e || (!e.point && (!checked || dayDiff(today, checked) >= retryDays))) todo.push(addr);
    }
  }
  const started = Date.now();
  const lines: string[][] = [];
  let stopped: string | null = null;
  for (const addr of todo) {
    if (Date.now() - started > budgetMs) break;
    try {
      const hit = await locateText(services, addr, near, true);
      const day = localStamp(services.now()).slice(0, 8);
      lines.push(hit ? [addr, String(hit.point.lat), String(hit.point.lng), hit.precision, hit.label, day] : [addr, "", "", "not found", "", day]);
    } catch (err) {
      stopped = (err as Error).message; // the map service is busy: the rest waits for the next run
      break;
    }
  }
  if (lines.length) {
    const res = await callJson(services, { method: "POST", url: sheetsUrl(id, sheetRange(cacheTab, "A1"), ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS"), headers: { authorization: `Bearer ${accessToken}` }, body: { values: lines } });
    if (res.status >= 400) throw googleError(res, "Google Sheets");
  }
  return {
    looked: lines.length,
    found: lines.filter((l) => l[1]).length,
    notFound: lines.filter((l) => !l[1]).length,
    left: todo.length - lines.length,
    known: [...cache.values()].filter((e) => e.point).length + lines.filter((l) => l[1]).length,
    rowsWithAddress,
    ...(stopped ? { stopped } : {}),
  };
};

/** "from the office" and the like, or a place, link or coordinates: the point, or a step error saying what's missing. */
async function pointOf(services: EngineServices, text: string, near: string, what: string): Promise<{ point: Point; precision: string; label: string }> {
  const hit = await locateText(services, text, near, true);
  if (!hit) throw new StepError(`Couldn't find ${what} ("${text}") on the map. Ask for a Google Maps link or the sector and city.`);
  return hit;
}

const roundKm = (km: number) => (km < 10 ? Math.round(km * 10) / 10 : Math.round(km));

/** How far from one place (the office when empty) to another, by road, with a Google Maps link for today's traffic. */
const mapsDistance: AppAction = async (p, services) => {
  const near = toText(p.near).trim();
  const homeName = toText(p.homeName).trim() || "the office";
  const fromText = toText(p.from).trim();
  const home = toText(p.home).trim();
  if (!fromText && !home) throw new StepError(`${homeName}'s location isn't set yet. Ask the owner for its Google Maps pin.`);
  const toTextValue = toText(p.to).trim();
  if (!toTextValue) throw new StepError("Where to? Give a place, address or map link");
  const from = await pointOf(services, fromText || home, near, fromText ? "the starting place" : homeName);
  const to = await pointOf(services, toTextValue, near, "that place");
  const line = straightKm(from.point, to.point);
  const [road] = await roadFrom(services, from.point, [to.point]);
  return {
    from: { place: fromText ? from.label : homeName, precision: from.precision },
    to: { place: to.label, precision: to.precision },
    ...(road ? { roadKm: road.km, minutesWithoutTraffic: road.minutes } : {}),
    straightKm: roundKm(line),
    directions: directionsLink(from.point, to.point),
    note: road
      ? "Road distance and time without traffic; the directions link shows today's traffic."
      : "The route service didn't answer: only the straight-line distance is known; the directions link has the road route.",
    ...(to.precision === "area" || from.precision === "area" ? { about: "Only the area was found, not the exact building: the distance is approximate." } : {}),
  };
};

/**
 * What's near a place: rows (open leads, site contacts) whose kept place is within the radius, nearest first,
 * with road km for the ones shown. Rows whose place isn't known yet are only counted.
 */
const mapsNearby: AppAction = async (p, services) => {
  const { accessToken } = await account(p, "google", services);
  const id = spreadsheetIdOf(p.spreadsheetId);
  const near = toText(p.near).trim();
  const where = toText(p.place).trim() || toText(p.home).trim();
  if (!where) throw new StepError("Near where? Give a place, an address, a map link or a shared location");
  const center = await pointOf(services, where, near, toText(p.place).trim() ? "that place" : "the office");
  const radius = Math.min(100, Math.max(0.2, toNumber(toText(p.radiusKm).trim() || 5, "Within (km)")));
  const limit = Math.min(20, Math.max(1, Math.floor(toNumber(p.limit ?? 6, "How many"))));
  const skip = new Set(toText(p.skipStatuses).split(",").map((s) => norm(s)).filter(Boolean));
  const cache = await mapCache(services, accessToken, id, toText(p.cacheSheet).trim() || "Map points");
  type Hit = { tab: string; id: string | null; name: string; status: string; who: string | null; what: string; km: number; precision: string; point: Point };
  const hits: Hit[] = [];
  let unknown = 0;
  for (const s of mapSources(p.sources)) {
    const { header, rows } = await readTable(services, accessToken, id, s.tab);
    const conditions = rowConditions(s.where, header);
    const c = (...names: string[]) => header.findIndex((h) => names.includes(h.trim().toLowerCase()));
    const idC = c("lead id", "id");
    const nameC = c("owner name", "name", "customer name", "client name");
    const statusC = c("status");
    const whoC = c("assigned to", "added by");
    const roleC = c("designation", "role", "enquiry type");
    const siteC = c("site / project", "site stage");
    for (const cells of rows) {
      const name = (cells[nameC] ?? "").trim();
      const addr = addressOf(header, cells, s.columns);
      if (!name && !addr) continue;
      const status = statusC >= 0 ? (cells[statusC] ?? "").trim() : "";
      if (skip.has(norm(status)) || !meetsConditions(conditions, cells)) continue;
      const e = addr ? cache.get(norm(addr)) : undefined;
      if (!e?.point) {
        unknown++;
        continue;
      }
      const km = straightKm(center.point, e.point);
      if (km > radius) continue;
      const what = [roleC >= 0 ? cells[roleC] : "", siteC >= 0 ? cells[siteC] : ""].map((x) => (x ?? "").trim()).filter(Boolean).join(" · ");
      hits.push({ tab: s.tab, id: idC >= 0 ? (cells[idC] ?? "").trim() || null : null, name: name || addr, status, who: whoC >= 0 ? (cells[whoC] ?? "").trim() || null : null, what, km, precision: e.precision, point: e.point });
    }
  }
  hits.sort((a, b) => a.km - b.km);
  const shown = hits.slice(0, limit);
  const road = await roadFrom(services, center.point, shown.map((h) => h.point));
  const list = shown.map((h, i) => ({
    tab: h.tab,
    id: h.id,
    name: h.name,
    status: h.status || null,
    who: h.who,
    about: h.what || null,
    straightKm: roundKm(h.km),
    ...(road[i] ? { roadKm: road[i]!.km, minutesWithoutTraffic: road[i]!.minutes } : {}),
    placeIs: h.precision === "exact" ? "exact" : "area only",
    directions: directionsLink(center.point, h.point),
  }));
  const dist = (x: (typeof list)[number]) => ("roadKm" in x ? `${x.roadKm} km by road, about ${x.minutesWithoutTraffic} min without traffic` : `${x.straightKm} km as the crow flies`);
  return {
    center: { place: center.label, precision: center.precision },
    radiusKm: radius,
    total: hits.length,
    shown: list.length,
    placeNotKnown: unknown,
    list,
    text: list.length
      ? list
          .map((x) => `• ${x.tab}: ${x.name}${x.id ? ` [${x.id}]` : ""}${x.status ? ` · ${x.status}` : ""}${x.who ? ` · ${x.who}` : ""}${x.about ? ` · ${x.about}` : ""} · ${dist(x)}${x.placeIs === "exact" ? "" : " (area only)"}`)
          .join("\n")
      : `Nothing within ${radius} km.`,
  };
};

export const APP_ACTIONS: Record<string, AppAction> = {
  ...MORE_APP_ACTIONS,
  ...WHATSAPP_WEB_ACTIONS,
  "app.whatsappWeb.send": whatsappWebSend,
  "app.whatsappWeb.schedule": whatsappWebSchedule,
  "app.drive.save": driveSave,
  "app.drive.saveFile": driveSaveFile,
  "app.drive.find": driveFind,
  "app.drive.read": driveRead,
  "app.whatsapp.send": whatsappSend,
  "app.calendar.create": calendarCreate,
  "app.telegram.send": telegramSend,
  "app.slack.send": slackSend,
  "app.gmail.send": gmailSend,
  "app.sheets.append": sheetsAppend,
  "app.sheets.text": sheetsText,
  "app.sheets.exportPdf": sheetsExportPdf,
  "app.sheets.backup": sheetsBackup,
  "app.sheets.trackChanges": sheetsTrackChanges,
  "app.followups.ask": followupAsk,
  "app.followups.remind": followupRemind,
  "app.followups.answered": followupAnswered,
  "app.sheets.read": sheetsRead,
  "app.sheets.find": sheetsFind,
  "app.tasks.add": tasksAdd,
  "app.tasks.due": tasksDue,
  "app.gmail.search": gmailSearch,
  "app.sheets.update": sheetsUpdate,
  "app.sheets.updateMany": sheetsUpdateMany,
  "app.sheets.rowAction": sheetsRowAction,
  "app.sheets.fillEmpty": sheetsFillEmpty,
  "app.postgres.query": postgresQuery,
  "app.smtp.send": smtpSend,
  "app.maps.place": mapsPlace,
  "app.maps.locateRows": mapsLocateRows,
  "app.invoice.make": invoiceMake,
  "app.maps.distance": mapsDistance,
  "app.maps.nearby": mapsNearby,
};

/** Runs the action once per input item; list results become one item each. */
export const appActionExecutor: Executor = async (ctx) => {
  const run = APP_ACTIONS[ctx.node.type];
  if (!run) throw new StepError(`Unknown app action ${ctx.node.type}`);
  const out: Item[] = [];
  for (let i = 0; i < ctx.items.length; i++) {
    const r = await run(ctx.params(i), ctx.services);
    for (const j of Array.isArray(r) ? r : [r]) out.push({ json: j });
  }
  return { outputs: { main: out } };
};
