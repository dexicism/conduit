import { describe, expect, it } from "vitest";
import { computeDoc, docKindOf, financialYear, indianWords, missingFor, nextNumber, parseItems, renderDocPdf, rupeesInWords, stateOf, type Company, type DocIn } from "./invoice";

const SELLER: Company = { name: "Test Traders", address: "Shop 4, Main Road, Sohna 122103", stateCode: "06", gstin: "06ABCDE1234F1Z5", phone: "98000 00109" };
const doc = (over: Partial<DocIn> = {}): DocIn => ({
  kind: "tax-invoice",
  number: null,
  date: "26-11-26",
  billTo: { name: "Mohan", address: "House 12, Sector 4, Sohna, Gurugram", phone: "9800000101" },
  items: parseItems("Sliding window 6x4 | 7610 | 2 Nos | 18500 | 18\nFitting charges | 9954 | 1 Job | 2500 | 18"),
  ...over,
});

describe("invoices", () => {
  it("reads lines written as Description | HSN | Qty Unit | Rate | GST% | Disc%", () => {
    expect(parseItems("1. Water purifier RO | 8421 | 1 Nos | 15,999 | 18 | 10\nfilter | 8421 | 2 | 450 |  |")).toEqual([
      { description: "Water purifier RO", hsn: "8421", qty: 1, unit: "Nos", rate: 15999, gst: 18, discount: 10 },
      { description: "filter", hsn: "8421", qty: 2, unit: "", rate: 450, gst: null, discount: 0 },
    ]);
  });

  it("splits GST into CGST and SGST in the same state, and rounds the total to the rupee", () => {
    const t = computeDoc(doc(), SELLER);
    expect(t.interState).toBe(false);
    expect(t.place).toEqual({ code: "06", name: "Haryana" });
    expect(t.taxable).toBe(39500);
    expect([t.cgst, t.sgst, t.igst]).toEqual([3555, 3555, 0]);
    expect(t.total).toBe(46610);
    expect(t.roundOff).toBe(0);
    expect(t.words).toBe("Rupees Forty Six Thousand Six Hundred Ten Only");
    expect(t.byRate).toEqual([{ rate: 18, taxable: 39500, cgst: 3555, sgst: 3555, igst: 0 }]);
  });

  it("charges IGST to another state, works back from GST-inclusive rates, and takes discounts off first", () => {
    const delhi = computeDoc(doc({ billTo: { name: "Kiran", address: "Saket, New Delhi", gstin: "07ABCDE1234F1Z3" } }), SELLER);
    expect(delhi.interState).toBe(true);
    expect([delhi.cgst, delhi.sgst, delhi.igst]).toEqual([0, 0, 7110]);
    const incl = computeDoc(doc({ items: parseItems("Purifier | 8421 | 1 | 11800 | 18"), pricesIncludeGst: true }), SELLER);
    expect([incl.taxable, incl.cgst, incl.sgst, incl.total]).toEqual([10000, 900, 900, 11800]);
    const disc = computeDoc(doc({ items: parseItems("Lift cabin | 8428 | 1 | 1000.55 | 5 | 10") }), SELLER);
    expect(disc.taxable).toBe(900.5);
    expect(disc.cgst + disc.sgst).toBe(45.03);
    expect([disc.total, disc.roundOff]).toEqual([946, 0.47]);
    // Mixed rates: one line per rate in the GST summary.
    const mixed = computeDoc(doc({ items: parseItems("A | 1 | 1 | 100 | 5\nB | 2 | 1 | 100 | 18\nC | 3 | 1 | 100 | 5") }), SELLER);
    expect(mixed.byRate.map((r) => [r.rate, r.taxable])).toEqual([[5, 200], [18, 100]]);
  });

  it("writes amounts in Indian words, lakh and crore, with paise", () => {
    expect(indianWords(1074600)).toBe("Ten Lakh Seventy Four Thousand Six Hundred");
    expect(indianWords(123456789)).toBe("Twelve Crore Thirty Four Lakh Fifty Six Thousand Seven Hundred Eighty Nine");
    expect(indianWords(100000)).toBe("One Lakh");
    expect(rupeesInWords(2500.5)).toBe("Rupees Two Thousand Five Hundred and Fifty Paise Only");
    expect(rupeesInWords(0)).toBe("Rupees Zero Only");
  });

  it("asks for everything that's missing at once, and checks GSTINs", () => {
    const m = missingFor(doc({ billTo: { name: "Mohan", gstin: "06XYZ" }, items: parseItems("Window | | 2 | 18500 |") }));
    expect(m).toEqual([
      'a correct client GSTIN ("06XYZ" doesn\'t look like one: 15 characters, like 06ABCDE1234F1Z5)',
      "the GST rate in %",
      "the HSN/SAC code",
      "the client's address",
      "the place of supply (the client's state)",
    ]);
    expect(missingFor(doc({ kind: "quotation", billTo: { name: "Mohan", state: "Haryana" }, items: parseItems("Window | | 2 | 18500 | 18") }))).toEqual([]);
    expect(missingFor(doc({ kind: "receipt", items: [], amount: 5000 }))).toEqual(["how it was paid (cash, UPI, cheque, bank transfer)"]);
    expect(missingFor(doc({ kind: "credit-note" }))).toEqual(["the invoice number it's against", "the reason (return, rate difference, discount)"]);
    expect(missingFor(doc({ kind: "challan", items: parseItems("Glass panels | 7007 | 6 Nos | |") }))).toEqual([]);
  });

  it("numbers each kind of document in its own series per financial year (April to March)", () => {
    expect(financialYear("26-11-26")).toBe("26-27");
    expect(financialYear("31-03-27")).toBe("26-27");
    expect(financialYear("01-04-27")).toBe("27-28");
    const used = ["TT/26-27/0001", "TT/26-27/0002", "TT/PI/26-27/0001", "TT/25-26/0040"];
    expect(nextNumber("TT", "tax-invoice", "26-11-26", used)).toBe("TT/26-27/0003");
    expect(nextNumber("TT", "proforma", "26-11-26", used)).toBe("TT/PI/26-27/0002");
    expect(nextNumber("TT", "receipt", "26-11-26", used)).toBe("TT/RC/26-27/0001");
    expect(nextNumber("TT", "tax-invoice", "02-04-27", used)).toBe("TT/27-28/0001");
    expect(nextNumber("TT", "credit-note", "26-11-26", []).length).toBeLessThanOrEqual(16);
  });

  it("knows the kind of document and the state from how people write them", () => {
    expect(["GST bill", "proforma", "quote", "delivery challan", "advance receipt", "credit note"].map(docKindOf)).toEqual(["tax-invoice", "proforma", "quotation", "challan", "receipt", "credit-note"]);
    expect(stateOf("Flat 3, Sohna Road, Gurugram")).toEqual({ code: "06", name: "Haryana" });
    expect(stateOf("27ABCDE1234F1Z1")).toEqual({ code: "27", name: "Maharashtra" });
    expect(stateOf("9")).toEqual({ code: "09", name: "Uttar Pradesh" });
    expect(stateOf("somewhere")).toBeNull();
  });

  it("draws every kind of document as a PDF, with a DRAFT mark on drafts", async () => {
    for (const kind of ["tax-invoice", "proforma", "quotation", "challan", "credit-note"] as const) {
      const d = doc({ kind, number: kind === "proforma" ? null : "TT/26-27/0001", against: "TT/26-27/0001", reason: "Return of 1 window" });
      const out = await renderDocPdf(d, SELLER, computeDoc(d, SELLER), { draft: kind === "proforma" });
      expect(out.base64.startsWith("JVBER")).toBe(true);
      expect(out.pages).toBe(1);
    }
    const r = doc({ kind: "receipt", number: "TT/RC/26-27/0001", items: [], amount: 25000, mode: "UPI", txnRef: "UTR 1234" });
    expect((await renderDocPdf(r, SELLER, computeDoc(r, SELLER), { draft: false })).pages).toBe(1);
    // Many lines run onto more pages, with the table heading again.
    const long = doc({ items: parseItems(Array.from({ length: 60 }, (_, i) => `Item ${i + 1} with a longer description to wrap | 7610 | 1 Nos | 100 | 18`).join("\n")) });
    expect((await renderDocPdf(long, SELLER, computeDoc(long, SELLER), { draft: false })).pages).toBeGreaterThan(1);
  });
});
