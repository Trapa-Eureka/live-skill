// DOCX extractor boundaries: the HTML-to-blocks conversion and how bad or oversized input is
// reported. Documents are built inside the test with JSZip (guardrail 4).
import JSZip from "jszip";
import { describe, expect, it, vi } from "vitest";
import {
  DOCX_MAX_ENTRIES,
  DOCX_MAX_UNCOMPRESSED_BYTES,
  DocxExtractor,
  htmlToBlocks,
} from "../src/adapters/extractors/docx.js";
import { TIMEOUT } from "../src/adapters/extractors/limits.js";

/** The smallest package mammoth accepts: content types, the root relationship and the body. */
async function makeDocx(body: string): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
  );
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

const paragraph = (text: string): string => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const corrupt = (detail: string) => ({ ok: false, error: { kind: "corrupt", detail } });

describe("htmlToBlocks", () => {
  it("turns headings into Markdown headings of the same level, trimmed", () => {
    expect(htmlToBlocks("<h1> Top </h1><h6>Deep</h6>")).toBe("\n\n# Top\n\n\n\n###### Deep\n\n");
  });

  it("writes links as [text](url), with either quote style, decoding the href", () => {
    expect(htmlToBlocks('<a href="https://e.test/?a=1&amp;b=2">both</a>')).toBe(
      "[both](https://e.test/?a=1&b=2)",
    );
    expect(htmlToBlocks("<a href='https://e.test/'>single</a>")).toBe("[single](https://e.test/)");
  });

  it("keeps a link inside a heading in the heading line", () => {
    expect(htmlToBlocks('<h2>See <a href="#s">this</a></h2>')).toBe("\n\n## See [this](#s)\n\n");
  });

  it("keeps the text of table cells apart and in order", () => {
    const html = "<table><tr><td><p>k</p></td><td><p>v</p></td></tr></table>";
    expect(htmlToBlocks(html).split(/\s+/u).filter(Boolean)).toEqual(["k", "v"]);
  });

  it("numbers ordered items, indents nested lists and restarts numbering in a new list", () => {
    expect(htmlToBlocks("<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>")).toBe(
      "\n1. a\n  - b\n2. c\n\n",
    );
    expect(htmlToBlocks("<ol><li>x</li></ol>")).toBe("\n1. x\n\n");
  });

  it("decodes each entity exactly once", () => {
    expect(htmlToBlocks("&lt;a&gt; &quot;b&quot; &#39;c&#39; &amp;lt;")).toBe("<a> \"b\" 'c' &lt;");
  });
});

const heading = (inner: string): string =>
  `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>${inner}</w:p>`;
const bookmark = (name: string): string =>
  `<w:bookmarkStart w:id="0" w:name="${name}"/><w:bookmarkEnd w:id="0"/>`;
const cell = (...content: string[]): string => `<w:tc>${content.join("")}</w:tc>`;
const row = (...cells: string[]): string => `<w:tr>${cells.join("")}</w:tr>`;
const table = (...rows: string[]): string => `<w:tbl>${rows.join("")}</w:tbl>`;

async function sections(body: string) {
  const result = await new DocxExtractor().extract(await makeDocx(body));
  if (!result.ok) throw new Error(result.error.kind);
  return result.value.sections.map(({ heading: h, text }) => ({ heading: h, text }));
}

describe("DocxExtractor: bookmarks", () => {
  it("leaves no brackets for a bookmark in a heading or a paragraph", async () => {
    const body =
      heading(`${bookmark("_Toc1")}<w:r><w:t>Title</w:t></w:r>`) +
      `<w:p>${bookmark("note")}<w:r><w:t>Body text.</w:t></w:r></w:p>`;
    expect(await sections(body)).toEqual([{ heading: "Title", text: "Body text." }]);
  });

  it("keeps a link that wraps a bookmark", () => {
    expect(htmlToBlocks('<a href="#s"><a id="b"></a>this</a> <a id="c"></a>end')).toBe(
      "[this](#s) end",
    );
  });

  it("keeps an internal link as a link", async () => {
    const body = `<w:p><w:hyperlink w:anchor="spot"><w:r><w:t>see here.</w:t></w:r></w:hyperlink></w:p>`;
    expect(await sections(body)).toEqual([{ heading: "", text: "[see here.](#spot)" }]);
  });
});

describe("DocxExtractor: tables", () => {
  it("puts each row on one line, cells separated by tabs", async () => {
    const body =
      heading("<w:r><w:t>Limits</w:t></w:r>") +
      table(
        row(cell(paragraph("Item")), cell(paragraph("Limit"))),
        row(cell(paragraph("Load")), cell(paragraph("20 kg"), paragraph("per shelf"))),
        row(cell("<w:p/>"), cell("<w:p/>")),
        row(cell(paragraph("Depth")), cell("<w:p/>"), cell(paragraph("30 cm"))),
      ) +
      paragraph("After the table.");
    expect(await sections(body)).toEqual([
      {
        heading: "Limits",
        text: "Item\tLimit\nLoad\t20 kg per shelf\nDepth\t\t30 cm\n\nAfter the table.",
      },
    ]);
  });

  it("flattens lists, line breaks and nested tables inside a cell", () => {
    const html =
      "<table><tr><td><p>k</p></td><td><ul><li>a</li><li>b<br />c</li></ul>" +
      "<table><tr><td><p>x</p></td><td><p>y</p></td></tr></table></td></tr></table>";
    expect(htmlToBlocks(html).trim()).toBe("k\t- a - b c x y");
  });

  it('does not turn a row that starts with "#" into a heading', async () => {
    const body =
      heading("<w:r><w:t>Parts</w:t></w:r>") +
      table(
        row(cell(paragraph("#")), cell(paragraph("Item"))),
        row(cell(paragraph("1")), cell(paragraph("Bolt"))),
      );
    expect(await sections(body)).toEqual([{ heading: "Parts", text: "\\#\tItem\n1\tBolt" }]);
  });

  it("keeps a heading inside a table cell as a heading", async () => {
    const body = table(row(cell(heading("<w:r><w:t>Setup</w:t></w:r>"), paragraph("Plug it in."))));
    expect(await sections(body)).toEqual([{ heading: "Setup", text: "Plug it in." }]);
  });
});

describe("DocxExtractor: what it accepts", () => {
  it.each([
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "noext", true],
    ["APPLICATION/VND.OPENXMLFORMATS-OFFICEDOCUMENT.WORDPROCESSINGML.DOCUMENT", "noext", true],
    ["application/octet-stream", "A.DOCX", true],
    ["application/msword", "old.doc", false],
    ["application/zip", "a.docx.zip", false],
  ])("supports(%j, %j) is %s", (mime, name, expected) => {
    expect(new DocxExtractor().supports(mime, name)).toBe(expected);
  });
});

describe("DocxExtractor: bad or oversized input", () => {
  it("ships with the D4 caps", () => {
    expect(DOCX_MAX_ENTRIES).toBe(200);
    expect(DOCX_MAX_UNCOMPRESSED_BYTES).toBe(60 * 1024 * 1024);
  });

  it("reports bytes that are not a ZIP as corrupt", async () => {
    const result = await new DocxExtractor().extract(new TextEncoder().encode("not a zip"));
    expect(result).toEqual(corrupt("Error"));
  });

  it("reports a ZIP that is not a Word document as corrupt", async () => {
    const zip = new JSZip();
    zip.file("readme.txt", "hello");
    const bytes = await zip.generateAsync({ type: "uint8array" });
    expect(await new DocxExtractor().extract(bytes)).toEqual(corrupt("Error"));
  });

  it("accepts exactly maxEntries entries and refuses one more with zip_budget", async () => {
    const bytes = await makeDocx(paragraph("hello"));
    expect((await new DocxExtractor({ maxEntries: 3 }).extract(bytes)).ok).toBe(true);
    expect(await new DocxExtractor({ maxEntries: 2 }).extract(bytes)).toEqual(
      corrupt("zip_budget"),
    );
  });

  it("applies the default entry cap when no option is given", async () => {
    const zip = new JSZip();
    for (let i = 0; i <= DOCX_MAX_ENTRIES; i += 1) zip.file(`${String(i)}.txt`, "x");
    const bytes = await zip.generateAsync({ type: "uint8array" });
    expect(await new DocxExtractor().extract(bytes)).toEqual(corrupt("zip_budget"));
  });

  it("reports a document without any text as empty_text", async () => {
    const result = await new DocxExtractor().extract(await makeDocx("<w:p/>"));
    expect(result).toEqual({ ok: false, error: { kind: "empty_text" } });
  });

  it("returns timeout for an already-aborted signal", async () => {
    const bytes = await makeDocx(paragraph("hello"));
    expect(await new DocxExtractor().extract(bytes, AbortSignal.abort())).toEqual(TIMEOUT);
  });

  it("returns timeout when the time cap runs out", async () => {
    const bytes = await makeDocx(paragraph("hello"));
    // Fake only the deadline timer and fire it before the parser can settle: no race with real time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = new DocxExtractor({ timeoutMs: 1_000 }).extract(bytes);
      vi.advanceTimersByTime(1_000);
      expect(await pending).toEqual(TIMEOUT);
    } finally {
      vi.useRealTimers();
    }
  });
});
