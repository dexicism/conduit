import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFImage, type PDFPage } from "pdf-lib";
import { pdfSafe } from "./pdf";

/**
 * Business documents for an Indian GST-registered seller: tax invoice, proforma invoice, quotation, delivery
 * challan, payment receipt and credit note. The money is worked out here (taxable value, CGST + SGST within the
 * state or IGST across states, round-off, amount in words); whoever asks only gives the lines. The PDF is drawn
 * with pdf-lib, so no browser or outside service is needed. Built-in fonts: ₹ is written "Rs.".
 */

export type DocKind = "tax-invoice" | "proforma" | "quotation" | "challan" | "receipt" | "credit-note";

export const DOC_KINDS: Record<DocKind, { title: string; series: string; tax: boolean; note: string }> = {
  "tax-invoice": { title: "TAX INVOICE", series: "", tax: true, note: "Original for Recipient" },
  proforma: { title: "PROFORMA INVOICE", series: "PI", tax: true, note: "Not a tax invoice" },
  quotation: { title: "QUOTATION", series: "QT", tax: true, note: "Not a tax invoice" },
  challan: { title: "DELIVERY CHALLAN", series: "DC", tax: false, note: "Not a tax invoice" },
  receipt: { title: "PAYMENT RECEIPT", series: "RC", tax: false, note: "" },
  "credit-note": { title: "CREDIT NOTE", series: "CN", tax: true, note: "Original for Recipient" },
};

/** "tax invoice", "Proforma", "quote", "delivery challan", "receipt", "credit note" → the kind. */
export function docKindOf(v: string): DocKind | null {
  const s = v.trim().toLowerCase();
  if (/credit/.test(s)) return "credit-note";
  if (/pro-?\s?forma|\bpi\b/.test(s)) return "proforma";
  if (/quot|estimate/.test(s)) return "quotation";
  if (/challan|delivery/.test(s)) return "challan";
  if (/receipt|payment|advance/.test(s)) return "receipt";
  if (/invoice|bill|tax/.test(s)) return "tax-invoice";
  return null;
}

/** GST state codes. */
export const STATES: Record<string, string> = {
  "01": "Jammu and Kashmir", "02": "Himachal Pradesh", "03": "Punjab", "04": "Chandigarh", "05": "Uttarakhand", "06": "Haryana",
  "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh", "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh", "13": "Nagaland",
  "14": "Manipur", "15": "Mizoram", "16": "Tripura", "17": "Meghalaya", "18": "Assam", "19": "West Bengal", "20": "Jharkhand", "21": "Odisha",
  "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat", "26": "Dadra and Nagar Haveli and Daman and Diu", "27": "Maharashtra",
  "29": "Karnataka", "30": "Goa", "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu", "34": "Puducherry", "35": "Andaman and Nicobar Islands",
  "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh", "97": "Other Territory",
};
const STATE_ALIASES: Record<string, string> = { "new delhi": "07", "nct of delhi": "07", "j&k": "01", "orissa": "21", "pondicherry": "34", "up": "09", "mp": "23", "hp": "02" };

/** A state from its name, its code ("06"), a GSTIN or an address that names it. */
export function stateOf(v: string): { code: string; name: string } | null {
  const s = v.trim().toLowerCase();
  if (!s) return null;
  const gst = /^(\d{2})[a-z]{5}\d{4}[a-z]/i.exec(s);
  if (gst && STATES[gst[1]!]) return { code: gst[1]!, name: STATES[gst[1]!]! };
  if (/^\d{1,2}$/.test(s)) {
    const code = s.padStart(2, "0");
    return STATES[code] ? { code, name: STATES[code]! } : null;
  }
  for (const [alias, code] of Object.entries(STATE_ALIASES)) if (new RegExp(`\\b${alias.replace(/[&]/g, "\\&")}\\b`).test(s)) return { code, name: STATES[code]! };
  const hit = Object.entries(STATES).sort((a, b) => b[1].length - a[1].length).find(([, name]) => s.includes(name.toLowerCase()));
  if (hit) return { code: hit[0], name: hit[1] };
  // Cities around the usual area, so "Sohna, Gurugram" is Haryana.
  if (/\b(gurugram|gurgaon|sohna|manesar|faridabad|panipat|rewari|sonipat|rohtak|palwal|karnal|ambala|hisar)\b/.test(s)) return { code: "06", name: STATES["06"]! };
  if (/\b(noida|ghaziabad|greater noida)\b/.test(s)) return { code: "09", name: STATES["09"]! };
  if (/\b(bhiwadi|jaipur|alwar|kota)\b/.test(s)) return { code: "08", name: STATES["08"]! };
  return null;
}

export const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

export interface Company {
  name: string;
  address: string;
  stateCode: string;
  gstin?: string;
  pan?: string;
  phone?: string;
  email?: string;
  website?: string;
  bank?: { name?: string; holder?: string; account?: string; ifsc?: string; branch?: string };
  upi?: string;
  terms?: Partial<Record<DocKind, string>>;
  signatory?: string;
  logo?: { bytes: Uint8Array; type: "png" | "jpg" } | null;
}

export interface Party {
  name: string;
  address?: string;
  phone?: string;
  gstin?: string;
  state?: string;
}

export interface LineIn {
  description: string;
  hsn?: string;
  qty: number | null;
  unit?: string;
  rate: number | null;
  /** Percent off the line, 0–100. */
  discount?: number;
  /** GST rate in percent; null = not given. */
  gst: number | null;
}

export interface DocIn {
  kind: DocKind;
  /** Null for a draft. */
  number: string | null;
  date: string;
  dueDate?: string;
  reference?: string;
  billTo: Party;
  shipTo?: Party | null;
  /** Where the supply is made (a state name, code or GSTIN); defaults to the ship-to or bill-to party. */
  placeOfSupply?: string;
  items: LineIn[];
  /** Rates include GST (MRP-style prices). */
  pricesIncludeGst?: boolean;
  notes?: string;
  validTill?: string;
  vehicle?: string;
  reason?: string;
  /** Credit note or receipt: the invoice it's against. */
  against?: string;
  /** Receipt. */
  amount?: number | null;
  mode?: string;
  txnRef?: string;
}

export interface LineOut extends LineIn {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  amount: number;
}

export interface Totals {
  lines: LineOut[];
  interState: boolean;
  place: { code: string; name: string } | null;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  roundOff: number;
  total: number;
  words: string;
  byRate: Array<{ rate: number; taxable: number; cgst: number; sgst: number; igst: number }>;
}

export const r2 = (n: number) => Math.round((n + Number.EPSILON * Math.sign(n)) * 100) / 100;

/** "2,45,000.00" */
export const inr = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
const two = (n: number) => (n < 20 ? ONES[n]! : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ""}`);
const three = (n: number) => [n >= 100 ? `${ONES[Math.floor(n / 100)]} Hundred` : "", n % 100 ? two(n % 100) : ""].filter(Boolean).join(" ");

/** Indian numbering in words: 1074600 → "Ten Lakh Seventy Four Thousand Six Hundred". */
export function indianWords(n: number): string {
  n = Math.floor(Math.abs(n));
  if (n === 0) return "Zero";
  const crore = Math.floor(n / 10_000_000);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  const thousand = Math.floor((n % 100_000) / 1000);
  const rest = n % 1000;
  return [crore ? `${crore >= 1000 ? indianWords(crore) : three(crore)} Crore` : "", lakh ? `${two(lakh)} Lakh` : "", thousand ? `${two(thousand)} Thousand` : "", rest ? three(rest) : ""]
    .filter(Boolean)
    .join(" ");
}

/** "Rupees Ten Lakh … Only", with paise when there are any. */
export function rupeesInWords(amount: number): string {
  const a = r2(Math.abs(amount));
  const rupees = Math.floor(a);
  const paise = Math.round((a - rupees) * 100);
  return `Rupees ${indianWords(rupees)}${paise ? ` and ${two(paise)} Paise` : ""} Only`;
}

const numOf = (v: string): number | null => {
  const s = v.replace(/[,₹\s]|rs\.?|inr|%/gi, "");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};

/**
 * Lines like "Sliding window 6x4 | 7610 | 2 Nos | 18500 | 18 | 5" (description | HSN | qty and unit | rate | GST% | discount%),
 * one per line. A line with only a description and an amount is a quantity of 1.
 */
export function parseItems(text: string): LineIn[] {
  return text
    .split(/\r?\n|;(?=\s*[^|]*\|)/)
    .map((l) => l.trim().replace(/^[-•*\d.)\s]+(?=\S)/, (m) => (/\d+\s*\|/.test(m) ? m : "")))
    .filter((l) => l && l.includes("|"))
    .map((l) => {
      const [description = "", hsn = "", qtyUnit = "", rate = "", gst = "", discount = ""] = l.split("|").map((x) => x.trim());
      const qm = /^([\d.,]+)\s*(.*)$/.exec(qtyUnit);
      return {
        description,
        hsn: hsn.replace(/\s/g, ""),
        qty: qm ? numOf(qm[1]!) : numOf(qtyUnit),
        unit: qm?.[2]?.trim() || "",
        rate: numOf(rate),
        gst: gst.trim() === "" ? null : numOf(gst),
        discount: numOf(discount) ?? 0,
      };
    });
}

function placeOf(doc: DocIn): { code: string; name: string } | null {
  for (const v of [doc.placeOfSupply, doc.shipTo?.gstin, doc.shipTo?.state, doc.billTo.gstin, doc.billTo.state, doc.shipTo?.address, doc.billTo.address]) {
    const s = v ? stateOf(v) : null;
    if (s) return s;
  }
  return null;
}

/** Everything a document needs before it can be made, as one list of plain sentences (empty = fine). */
export function missingFor(doc: DocIn): string[] {
  const k = DOC_KINDS[doc.kind];
  const out: string[] = [];
  if (!doc.billTo.name.trim()) out.push("the client's name");
  for (const [who, g] of [["client", doc.billTo.gstin], ["ship-to", doc.shipTo?.gstin]] as const) {
    if (g && !GSTIN.test(g.trim().toUpperCase())) out.push(`a correct ${who} GSTIN ("${g}" doesn't look like one: 15 characters, like 06ABCDE1234F1Z5)`);
  }
  if (doc.kind === "receipt") {
    if (!(doc.amount && doc.amount > 0)) out.push("the amount received");
    if (!doc.mode?.trim()) out.push("how it was paid (cash, UPI, cheque, bank transfer)");
    return out;
  }
  if (!doc.items.length) out.push("the items (description, quantity, rate)");
  doc.items.forEach((it, i) => {
    const n = doc.items.length > 1 ? ` for item ${i + 1}` : "";
    if (!it.description.trim()) out.push(`a description${n}`);
    if (!(it.qty && it.qty > 0)) out.push(`the quantity${n}`);
    if (doc.kind !== "challan" && (it.rate === null || it.rate < 0)) out.push(`the rate${n}`);
    if (k.tax && (it.gst === null || it.gst < 0 || it.gst > 40)) out.push(`the GST rate in %${n}`);
    if ((doc.kind === "tax-invoice" || doc.kind === "credit-note") && !it.hsn?.trim()) out.push(`the HSN/SAC code${n}`);
    if ((it.discount ?? 0) < 0 || (it.discount ?? 0) > 100) out.push(`a discount between 0 and 100 %${n}`);
  });
  if ((doc.kind === "tax-invoice" || doc.kind === "credit-note" || doc.kind === "challan") && !doc.billTo.address?.trim()) out.push("the client's address");
  if (k.tax && !placeOf(doc)) out.push("the place of supply (the client's state)");
  if (doc.kind === "credit-note") {
    if (!doc.against?.trim()) out.push("the invoice number it's against");
    if (!doc.reason?.trim()) out.push("the reason (return, rate difference, discount)");
  }
  return [...new Set(out)];
}

/** The money: each line's taxable value and GST, totals, round-off, GST by rate and the total in words. */
export function computeDoc(doc: DocIn, company: Pick<Company, "stateCode">): Totals {
  const place = placeOf(doc);
  const interState = Boolean(place && place.code !== company.stateCode.padStart(2, "0"));
  const tax = DOC_KINDS[doc.kind].tax;
  const lines: LineOut[] = doc.items.map((it) => {
    const gross = (it.qty ?? 0) * (it.rate ?? 0);
    const net = gross * (1 - (it.discount ?? 0) / 100);
    const g = tax ? (it.gst ?? 0) : 0;
    const taxable = r2(doc.pricesIncludeGst && g ? net / (1 + g / 100) : net);
    const t = r2((taxable * g) / 100);
    const cgst = interState ? 0 : r2(t / 2);
    const sgst = interState ? 0 : r2(t - cgst);
    const igst = interState ? t : 0;
    return { ...it, taxable, cgst, sgst, igst, amount: r2(taxable + t) };
  });
  const sum = (f: (l: LineOut) => number) => r2(lines.reduce((s, l) => s + f(l), 0));
  const taxable = sum((l) => l.taxable);
  const cgst = sum((l) => l.cgst);
  const sgst = sum((l) => l.sgst);
  const igst = sum((l) => l.igst);
  const exact = doc.kind === "receipt" ? r2(doc.amount ?? 0) : r2(taxable + cgst + sgst + igst);
  const total = doc.kind === "receipt" ? exact : Math.round(exact);
  const rates = [...new Set(lines.map((l) => (tax ? (l.gst ?? 0) : 0)))].sort((a, b) => a - b);
  return {
    lines,
    interState,
    place,
    taxable,
    cgst,
    sgst,
    igst,
    roundOff: r2(total - exact),
    total,
    words: rupeesInWords(total),
    byRate: tax
      ? rates.map((rate) => {
          const ls = lines.filter((l) => (l.gst ?? 0) === rate);
          const s = (f: (l: LineOut) => number) => r2(ls.reduce((a, l) => a + f(l), 0));
          return { rate, taxable: s((l) => l.taxable), cgst: s((l) => l.cgst), sgst: s((l) => l.sgst), igst: s((l) => l.igst) };
        })
      : [],
  };
}

/** The financial year a date (DD-MM-YY or YYYY-MM-DD) falls in, as "26-27" (April to March). */
export function financialYear(date: string): string {
  const m = /^(\d{4})-(\d{2})/.exec(date) ?? null;
  const d = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(date.trim());
  const year = m ? Number(m[1]) : d ? Number(d[3]!.length === 2 ? `20${d[3]}` : d[3]) : new Date().getFullYear();
  const month = m ? Number(m[2]) : d ? Number(d[2]) : new Date().getMonth() + 1;
  const start = month >= 4 ? year : year - 1;
  return `${String(start).slice(2)}-${String(start + 1).slice(2)}`;
}

/** The next number in a series: "BA/26-27/0007" after "BA/26-27/0006" (per financial year, per kind). */
export function nextNumber(prefix: string, kind: DocKind, date: string, existing: string[]): string {
  const series = DOC_KINDS[kind].series;
  const head = `${prefix}/${series ? `${series}/` : ""}${financialYear(date)}/`;
  const max = existing.filter((n) => n.startsWith(head)).map((n) => Number(n.slice(head.length)) || 0).reduce((a, b) => Math.max(a, b), 0);
  return `${head}${String(max + 1).padStart(4, "0")}`;
}

// ---------------------------------------------------------------- the PDF

const NAVY = rgb(0.12, 0.23, 0.37);
const INK = rgb(0.12, 0.13, 0.16);
const MUTED = rgb(0.4, 0.43, 0.48);
const LINE = rgb(0.78, 0.8, 0.84);
const SOFT = rgb(0.94, 0.95, 0.97);
const PAGE = { w: 595.28, h: 841.89 };
const M = 34;

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/ +/)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) line = next;
      else {
        if (line) out.push(line);
        let w = word;
        while (font.widthOfTextAtSize(w, size) > width && w.length > 1) {
          let cut = w.length - 1;
          while (cut > 1 && font.widthOfTextAtSize(w.slice(0, cut), size) > width) cut--;
          out.push(w.slice(0, cut));
          w = w.slice(cut);
        }
        line = w;
      }
    }
    out.push(line);
  }
  return out;
}

const qtyText = (l: LineIn) => `${l.qty ?? ""}${l.unit ? ` ${l.unit}` : ""}`.trim();
const pct = (n: number | null | undefined) => (n === null || n === undefined ? "" : `${Number.isInteger(n) ? n : n.toFixed(2).replace(/0+$/, "")}%`);

export async function renderDocPdf(doc: DocIn, company: Company, totals: Totals, opts: { draft: boolean }): Promise<{ base64: string; size: number; pages: number }> {
  const replaced = new Set<string>();
  const t = (s: unknown) => pdfSafe(s === null || s === undefined ? "" : String(s), replaced);
  const pdf = await PDFDocument.create();
  const kind = DOC_KINDS[doc.kind];
  pdf.setTitle(t(`${kind.title} ${doc.number ?? "DRAFT"} ${doc.billTo.name}`));
  pdf.setAuthor(t(company.name));
  pdf.setProducer("Conduit");
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let logo: PDFImage | null = null;
  if (company.logo) {
    try {
      logo = company.logo.type === "png" ? await pdf.embedPng(company.logo.bytes) : await pdf.embedJpg(company.logo.bytes);
    } catch {
      logo = null; // a broken logo never stops the document
    }
  }
  const W = PAGE.w - 2 * M;
  let page: PDFPage = pdf.addPage([PAGE.w, PAGE.h]);
  let y = PAGE.h - M;
  let onNewPage = () => {};
  const newPage = () => {
    page = pdf.addPage([PAGE.w, PAGE.h]);
    y = PAGE.h - M;
    onNewPage();
  };
  const need = (h: number) => {
    if (y - h < M + 30) newPage();
  };
  const draw = (s: string, x: number, yy: number, size: number, f: PDFFont = font, color = INK) => page.drawText(t(s), { x, y: yy, size, font: f, color });
  const right = (s: string, xRight: number, yy: number, size: number, f: PDFFont = font, color = INK) => draw(s, xRight - f.widthOfTextAtSize(t(s), size), yy, size, f, color);
  const lines = (s: string, f: PDFFont, size: number, w: number) => wrap(t(s), f, size, w);

  // ---- header: company left, document title right
  const titleW = 190;
  let x0 = M;
  if (logo) {
    const h = 44;
    const w = Math.min(110, (logo.width / logo.height) * h);
    page.drawImage(logo, { x: M, y: y - h, width: w, height: h });
    x0 = M + w + 10;
  }
  const leftW = PAGE.w - M - titleW - x0 - 10;
  let ly = y - 16;
  for (const l of lines(company.name, bold, 15, leftW)) {
    draw(l, x0, ly, 15, bold, NAVY);
    ly -= 17;
  }
  const idLine = [company.gstin ? `GSTIN: ${company.gstin}` : "", company.pan ? `PAN: ${company.pan}` : ""].filter(Boolean).join("  ·  ");
  const contact = [company.phone, company.email, company.website].filter(Boolean).join("  ·  ");
  for (const l of [...lines(company.address, font, 8.2, leftW), ...(idLine ? lines(idLine, bold, 8.2, leftW) : []), ...(contact ? lines(contact, font, 8.2, leftW) : [])]) {
    draw(l, x0, ly, 8.2, l.startsWith("GSTIN") || l.startsWith("PAN") ? bold : font, l.startsWith("GSTIN") || l.startsWith("PAN") ? INK : MUTED);
    ly -= 10.5;
  }
  right(kind.title, PAGE.w - M, y - 18, 16, bold, NAVY);
  if (kind.note) right(kind.note, PAGE.w - M, y - 31, 7.5, font, MUTED);
  if (opts.draft) right("DRAFT - for checking, not valid", PAGE.w - M, y - 43, 8, bold, rgb(0.75, 0.1, 0.1));
  y = Math.min(ly, y - 50) - 4;
  page.drawLine({ start: { x: M, y }, end: { x: PAGE.w - M, y }, thickness: 1.2, color: NAVY });
  y -= 8;

  // ---- parties and details: three boxes
  const details: Array<[string, string]> = [
    [doc.kind === "receipt" ? "Receipt No." : doc.kind === "quotation" ? "Quotation No." : doc.kind === "challan" ? "Challan No." : doc.kind === "credit-note" ? "Credit Note No." : "Invoice No.", doc.number ?? "DRAFT"],
    ["Date", doc.date],
    ...(doc.dueDate && doc.kind !== "receipt" ? ([["Due Date", doc.dueDate]] as Array<[string, string]>) : []),
    ...(doc.validTill ? ([["Valid Till", doc.validTill]] as Array<[string, string]>) : []),
    ...(totals.place && kind.tax ? ([["Place of Supply", `${totals.place.name} (${totals.place.code})`]] as Array<[string, string]>) : []),
    ...(doc.against ? ([[doc.kind === "receipt" ? "Against" : "Against Invoice", doc.against]] as Array<[string, string]>) : []),
    ...(doc.reference ? ([["Reference", doc.reference]] as Array<[string, string]>) : []),
    ...(doc.vehicle ? ([["Vehicle No.", doc.vehicle]] as Array<[string, string]>) : []),
    ...(doc.kind === "challan" && doc.reason ? ([["Purpose", doc.reason]] as Array<[string, string]>) : []),
  ];
  const party = (p: Party, label: string) => [
    label,
    p.name,
    ...(p.address ? [p.address] : []),
    ...(p.phone ? [`Phone: ${p.phone}`] : []),
    ...(p.gstin ? [`GSTIN: ${p.gstin.toUpperCase()}`] : []),
  ];
  const boxes: string[][] = doc.kind === "receipt" ? [party(doc.billTo, "Received from")] : [party(doc.billTo, "Bill To"), party(doc.shipTo ?? { name: "Same as billing address" }, "Ship To")];
  const detailW = 180;
  const boxW = (W - detailW) / boxes.length;
  const boxLines = boxes.map((b) => b.flatMap((s, i) => (i === 0 ? [s] : lines(s, i === 1 ? bold : font, 8.6, boxW - 14))));
  const detailLines = details.map(([k, v]) => ({ k, v: lines(v, bold, 8.6, detailW - 84) }));
  const boxH = Math.max(...boxLines.map((b) => b.length * 11 + 12), detailLines.reduce((s, d) => s + d.v.length * 11, 0) + 12);
  need(boxH + 10);
  boxes.forEach((_, i) => {
    const bx = M + i * boxW;
    page.drawRectangle({ x: bx, y: y - boxH, width: boxW, height: boxH, borderColor: LINE, borderWidth: 0.8 });
    let by = y - 13;
    boxLines[i]!.forEach((l, k) => {
      draw(l, bx + 7, by, k === 0 ? 7.5 : 8.6, k === 0 || k === 1 ? bold : font, k === 0 ? MUTED : INK);
      by -= 11;
    });
  });
  const dx = M + W - detailW;
  page.drawRectangle({ x: dx, y: y - boxH, width: detailW, height: boxH, color: SOFT, borderColor: LINE, borderWidth: 0.8 });
  let dy = y - 13;
  for (const d of detailLines) {
    draw(d.k, dx + 7, dy, 8, font, MUTED);
    d.v.forEach((v, k) => {
      draw(v, dx + 80, dy - k * 11, 8.6, bold);
    });
    dy -= d.v.length * 11;
  }
  y -= boxH + 12;

  // ---- receipt: the sentence and the amount, then the signature
  if (doc.kind === "receipt") {
    const sentence = `Received with thanks from ${doc.billTo.name} the sum of ${totals.words} (Rs. ${inr(totals.total)}) by ${doc.mode}${doc.txnRef ? ` (ref. ${doc.txnRef})` : ""}${doc.against ? ` against ${doc.against}` : ""}${doc.notes ? `, ${doc.notes}` : ""}.`;
    for (const l of lines(sentence, font, 10.5, W)) {
      need(16);
      draw(l, M, y - 11, 10.5);
      y -= 16;
    }
    y -= 10;
    page.drawRectangle({ x: M, y: y - 34, width: 230, height: 34, color: SOFT, borderColor: NAVY, borderWidth: 1 });
    draw("Amount received", M + 10, y - 14, 8, font, MUTED);
    draw(`Rs. ${inr(totals.total)}`, M + 10, y - 28, 13, bold, NAVY);
    y -= 50;
  } else {
    // ---- items
    const tax = kind.tax;
    const priced = doc.kind !== "challan" || doc.items.some((i) => i.rate !== null);
    const hasDisc = doc.items.some((i) => (i.discount ?? 0) > 0);
    type Col = { h: string; w: number; align: "l" | "r" | "c"; v: (l: LineOut, n: number) => string };
    const cols: Col[] = [
      { h: "#", w: 18, align: "c", v: (_l, n) => String(n) },
      { h: "Description", w: 0, align: "l", v: (l) => l.description },
      { h: "HSN/SAC", w: 46, align: "c", v: (l) => l.hsn ?? "" },
      { h: "Qty", w: 46, align: "r", v: (l) => qtyText(l) },
      ...(priced ? [{ h: "Rate", w: 58, align: "r" as const, v: (l: LineOut) => (l.rate === null ? "" : inr(l.rate)) }] : []),
      ...(hasDisc ? [{ h: "Disc.", w: 32, align: "r" as const, v: (l: LineOut) => (l.discount ? pct(l.discount) : "") }] : []),
      ...(priced ? [{ h: tax ? "Taxable" : "Value", w: 64, align: "r" as const, v: (l: LineOut) => inr(l.taxable) }] : []),
      ...(tax ? [{ h: "GST", w: 32, align: "r" as const, v: (l: LineOut) => pct(l.gst) }, { h: "GST Amt", w: 54, align: "r" as const, v: (l: LineOut) => inr(r2(l.cgst + l.sgst + l.igst)) }] : []),
      ...(priced && tax ? [{ h: "Amount", w: 66, align: "r" as const, v: (l: LineOut) => inr(l.amount) }] : []),
    ];
    const fixed = cols.reduce((s, c) => s + c.w, 0);
    cols[1]!.w = W - fixed;
    const xs = cols.map((_, i) => M + cols.slice(0, i).reduce((s, c) => s + c.w, 0));
    const pad = 4;
    const size = 8.4;
    const drawRow = (cells: string[], head: boolean) => {
      const wrapped = cells.map((c, i) => wrap(t(c), head ? bold : font, head ? 7.8 : size, cols[i]!.w - 2 * pad));
      const h = Math.max(...wrapped.map((w) => w.length)) * 10.5 + 8;
      need(h);
      if (head) page.drawRectangle({ x: M, y: y - h, width: W, height: h, color: NAVY });
      wrapped.forEach((ls, i) =>
        ls.forEach((l, k) => {
          const f = head ? bold : font;
          const sz = head ? 7.8 : size;
          const w = f.widthOfTextAtSize(l, sz);
          const c = cols[i]!;
          const x = c.align === "r" ? xs[i]! + c.w - pad - w : c.align === "c" ? xs[i]! + (c.w - w) / 2 : xs[i]! + pad;
          page.drawText(l, { x, y: y - 11 - k * 10.5, size: sz, font: f, color: head ? rgb(1, 1, 1) : INK });
        }),
      );
      y -= h;
      if (!head) page.drawLine({ start: { x: M, y }, end: { x: M + W, y }, thickness: 0.5, color: LINE });
    };
    const head = cols.map((c) => c.h);
    drawRow(head, true);
    onNewPage = () => drawRow(head, true);
    totals.lines.forEach((l, n) => drawRow(cols.map((c) => c.v(l, n + 1)), false));
    onNewPage = () => {};
    y -= 8;

    // ---- totals (right) and words + GST by rate (left)
    if (priced) {
      const rows: Array<[string, string, boolean]> = [
        [tax ? "Taxable Value" : "Total Value", inr(totals.taxable), false],
        ...(tax && !totals.interState ? ([["CGST", inr(totals.cgst), false], ["SGST", inr(totals.sgst), false]] as Array<[string, string, boolean]>) : []),
        ...(tax && totals.interState ? ([["IGST", inr(totals.igst), false]] as Array<[string, string, boolean]>) : []),
        ...(totals.roundOff ? ([["Round Off", `${totals.roundOff > 0 ? "+" : ""}${inr(totals.roundOff)}`, false]] as Array<[string, string, boolean]>) : []),
        [doc.kind === "quotation" ? "Total (Rs.)" : doc.kind === "credit-note" ? "Credit Amount (Rs.)" : "Grand Total (Rs.)", inr(totals.total), true],
      ];
      const tw = 200;
      const tx = M + W - tw;
      const leftW2 = W - tw - 14;
      const wordsLines = lines(totals.words, bold, 8.6, leftW2);
      const rateRows = tax ? totals.byRate : [];
      const leftH = 12 + wordsLines.length * 11 + (rateRows.length ? 16 + (rateRows.length + 1) * 11 : 0);
      const rightH = rows.length * 15 + 4;
      need(Math.max(leftH, rightH) + 6);
      let ty = y;
      rows.forEach(([k, v, strong]) => {
        if (strong) page.drawRectangle({ x: tx, y: ty - 17, width: tw, height: 17, color: NAVY });
        draw(k, tx + 7, ty - 12, strong ? 9.5 : 8.6, strong ? bold : font, strong ? rgb(1, 1, 1) : MUTED);
        right(v, tx + tw - 7, ty - 12, strong ? 9.5 : 8.6, bold, strong ? rgb(1, 1, 1) : INK);
        ty -= strong ? 17 : 15;
      });
      let wy = y;
      draw("Amount in words", M, wy - 9, 7.5, font, MUTED);
      wy -= 12;
      for (const l of wordsLines) {
        draw(l, M, wy - 9, 8.6, bold);
        wy -= 11;
      }
      if (rateRows.length) {
        wy -= 6;
        const rc = totals.interState ? ["GST rate", "Taxable", "IGST"] : ["GST rate", "Taxable", "CGST", "SGST"];
        const cw = Math.min(70, leftW2 / rc.length);
        rc.forEach((h, i) => draw(h, M + i * cw, wy - 9, 7.5, bold, MUTED));
        wy -= 11;
        for (const r of rateRows) {
          const vals = totals.interState ? [pct(r.rate), inr(r.taxable), inr(r.igst)] : [pct(r.rate), inr(r.taxable), inr(r.cgst), inr(r.sgst)];
          vals.forEach((v, i) => draw(v, M + i * cw, wy - 9, 8));
          wy -= 11;
        }
      }
      y = Math.min(ty, wy) - 10;
    }
  }

  // ---- bank details, terms, signature
  const bank = company.bank;
  const bankLines = bank && (bank.account || bank.ifsc) && doc.kind !== "challan" && doc.kind !== "receipt"
    ? [
        ...(bank.holder ? [`Account name: ${bank.holder}`] : []),
        ...(bank.name ? [`Bank: ${bank.name}${bank.branch ? `, ${bank.branch}` : ""}`] : []),
        ...(bank.account ? [`Account no.: ${bank.account}`] : []),
        ...(bank.ifsc ? [`IFSC: ${bank.ifsc}`] : []),
        ...(company.upi ? [`UPI: ${company.upi}`] : []),
      ]
    : [];
  const terms = [doc.kind !== "receipt" && doc.notes ? `Note: ${doc.notes}` : "", company.terms?.[doc.kind] ?? ""].filter(Boolean).join("\n");
  const signW = 190;
  const leftW3 = W - signW - 14;
  const termLines = terms ? lines(terms, font, 7.8, leftW3) : [];
  const blockH = Math.max((bankLines.length ? 14 + bankLines.length * 10.5 : 0) + (termLines.length ? 16 + termLines.length * 9.5 : 0), 70);
  need(blockH + 10);
  let by = y;
  if (bankLines.length) {
    draw("Bank details", M, by - 9, 7.5, bold, MUTED);
    by -= 13;
    for (const l of bankLines) {
      draw(l, M, by - 9, 8.4);
      by -= 10.5;
    }
    by -= 4;
  }
  if (termLines.length) {
    draw("Terms and conditions", M, by - 9, 7.5, bold, MUTED);
    by -= 13;
    for (const l of termLines) {
      draw(l, M, by - 8, 7.8, font, MUTED);
      by -= 9.5;
    }
  }
  const sx = M + W - signW;
  right(`For ${company.signatory || company.name}`, sx + signW, y - 10, 8.8, bold);
  page.drawLine({ start: { x: sx + 30, y: y - 52 }, end: { x: sx + signW, y: y - 52 }, thickness: 0.6, color: LINE });
  right("Authorised Signatory", sx + signW, y - 62, 7.8, font, MUTED);
  y = Math.min(by, y - 70) - 6;

  // ---- every page: footer, page number, and a DRAFT mark across drafts
  const pages = pdf.getPages();
  pages.forEach((p, i) => {
    const foot = t(`This is a computer-generated ${kind.title.toLowerCase()}.${replaced.size ? ' Some characters could not be shown and appear as "?".' : ""}`);
    p.drawText(foot, { x: M, y: M - 14, size: 7, font, color: MUTED });
    const n = `${i + 1} / ${pages.length}`;
    p.drawText(n, { x: PAGE.w - M - font.widthOfTextAtSize(n, 7), y: M - 14, size: 7, font, color: MUTED });
    if (opts.draft) p.drawText("DRAFT", { x: 130, y: 300, size: 120, font: bold, color: rgb(0.85, 0.2, 0.2), opacity: 0.12, rotate: degrees(35) });
  });
  const bytes = await pdf.save();
  return { base64: Buffer.from(bytes).toString("base64"), size: bytes.length, pages: pages.length };
}
