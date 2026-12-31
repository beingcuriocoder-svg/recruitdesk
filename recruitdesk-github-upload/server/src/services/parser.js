const JSZip = require("jszip");
const mammoth = require("mammoth");
const pdfParse = require("pdf-parse");
const sanitizeHtml = require("sanitize-html");

function normalizeLinesFromText(rawText) {
  return String(rawText || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split(/\n+/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0);
}

function unescapeXml(str) {
  return String(str || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractParagraphTextFromXml(pXml) {
  const parts = [];
  const tRegex = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let m;
  while ((m = tRegex.exec(pXml)) !== null) {
    parts.push(unescapeXml(m[1]));
  }
  return parts.join("").replace(/[ \t]+/g, " ").trim();
}

// Walks top-level and table-nested <w:p> blocks in document order with exact byte offsets
function locateDocxParagraphs(xml) {
  const paragraphs = [];
  const pRegex = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let match;
  let pIndex = 0;
  while ((match = pRegex.exec(xml)) !== null) {
    const pXml = match[0];
    const text = extractParagraphTextFromXml(pXml);
    const isTableCell = xml.slice(Math.max(0, match.index - 200), match.index).includes("<w:tc");
    const isHeadingStyle = /<w:pStyle\s+w:val="(Heading|Title|Subtitle)/i.test(pXml);
    const isList = /<w:numPr>/.test(pXml);
    paragraphs.push({
      p_index: pIndex,
      start: match.index,
      end: match.index + pXml.length,
      text,
      is_table_cell: isTableCell,
      is_heading: isHeadingStyle,
      is_list: isList,
    });
    pIndex++;
  }
  return paragraphs;
}

function detectSectionName(line, prevSection) {
  const clean = String(line || "").replace(/[:\s]+$/, "").trim();
  if (clean.length < 40) {
    if (/^(executive\s+)?summary|profile|objective/i.test(clean)) return "summary";
    if (/^(work\s+|professional\s+)?experience|employment|career/i.test(clean)) return "experience";
    if (/^(core\s+|technical\s+)?skills|technologies|competencies/i.test(clean)) return "skills";
    if (/^education|academic/i.test(clean)) return "education";
    if (/^certifications?|licenses?/i.test(clean)) return "certifications";
  }
  return prevSection;
}

async function parseDocxWithLayout(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const docXmlFile = zip.file("word/document.xml");
  const docXml = docXmlFile ? await docXmlFile.async("string") : "";

  const allParts = Object.keys(zip.files);
  const hasHeaders = allParts.some((k) => /^word\/header\d*\.xml$/i.test(k));
  const hasFooters = allParts.some((k) => /^word\/footer\d*\.xml$/i.test(k));
  const hasStyles = allParts.includes("word/styles.xml");

  const located = locateDocxParagraphs(docXml);
  const nonEmptyBlocks = [];
  const nodeMap = {};
  let currentSection = "header";

  for (const p of located) {
    if (!p.text) continue;
    currentSection = detectSectionName(p.text, currentSection);
    const lineNum = nonEmptyBlocks.length + 1;
    const nodeId = `N${String(lineNum).padStart(3, "0")}`;
    const hasRuns = /<w:t(?:\s[^>]*)?>/.test(docXml.slice(p.start, p.end));
    const block = {
      node_id: nodeId,
      line_number: lineNum,
      p_index: p.p_index,
      section: currentSection,
      text: p.text,
      is_bullet: p.is_list,
      is_table_cell: p.is_table_cell,
      kind: p.is_heading ? "heading" : p.is_list ? "list_item" : p.is_table_cell ? "table_cell" : "paragraph",
    };
    nonEmptyBlocks.push(block);
    nodeMap[lineNum] = {
      kind: hasRuns ? "docx_run" : "docx_para",
      refId: `p:${p.p_index}`,
      nodeId,
      section: currentSection,
      isBullet: p.is_list,
      isTableCell: p.is_table_cell,
    };
  }

  let htmlPreview = "";
  try {
    const conv = await mammoth.convertToHtml({ buffer });
    htmlPreview = sanitizeHtml(conv.value || "", {
      allowedTags: ["h1", "h2", "h3", "h4", "p", "ul", "ol", "li", "strong", "b", "em", "i", "u", "br", "table", "thead", "tbody", "tr", "th", "td", "div", "span"],
      allowedAttributes: {
        td: ["colspan", "rowspan"],
        th: ["colspan", "rowspan"],
      },
    });
  } catch {
    htmlPreview = "";
  }

  const lines = nonEmptyBlocks.map((b) => b.text);
  const layoutSnapshot = {
    source_type: "docx",
    has_styles: hasStyles,
    has_headers: hasHeaders,
    has_footers: hasFooters,
    has_tables: located.some((p) => p.is_table_cell),
    page_count: 1,
    blocks: nonEmptyBlocks,
    html_preview: htmlPreview,
  };

  return {
    lines,
    rawText: lines.join("\n"),
    sourceType: "docx",
    ext: ".docx",
    mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    nodeMap,
    layoutSnapshot,
  };
}

// Line-preserving PDF text extractor using pdf-parse's pagerender hook with page/geometry snapshot
async function extractPdfWithLayout(buffer) {
  const pages = [];
  const data = await pdfParse(buffer, {
    async pagerender(pageData) {
      const pageNum = pages.length + 1;
      const textContent = await pageData.getTextContent({
        normalizeWhitespace: false,
        disableCombineTextItems: false,
      });
      const rows = new Map();
      for (const item of textContent.items) {
        const str = (item.str || "").trim();
        if (!str) continue;
        const y = Math.round(item.transform[5] / 3) * 3;
        const x = item.transform[4];
        if (!rows.has(y)) rows.set(y, []);
        rows.get(y).push({ x, str });
      }
      const sortedYs = [...rows.keys()].sort((a, b) => b - a);
      const pageLines = sortedYs
        .map((y) => ({
          y,
          text: rows
            .get(y)
            .sort((a, b) => a.x - b.x)
            .map((it) => it.str)
            .join(" ")
            .replace(/\s+/g, " ")
            .trim(),
        }))
        .filter((r) => r.text.length > 0);
      pages.push({ page_number: pageNum, rows: pageLines });
      return pageLines.map((r) => r.text).join("\n");
    },
  });

  const blocks = [];
  const nodeMap = {};
  let currentSection = "header";
  for (const page of pages) {
    for (const row of page.rows) {
      currentSection = detectSectionName(row.text, currentSection);
      const lineNum = blocks.length + 1;
      const nodeId = `N${String(lineNum).padStart(3, "0")}`;
      blocks.push({
        node_id: nodeId,
        line_number: lineNum,
        page_number: page.page_number,
        y_pos: row.y,
        section: currentSection,
        text: row.text,
        kind: "line",
      });
      nodeMap[lineNum] = {
        kind: "pdf_line",
        refId: `p:${page.page_number}:y:${row.y}`,
        nodeId,
        section: currentSection,
        pageNumber: page.page_number,
      };
    }
  }

  const lines = blocks.length ? blocks.map((b) => b.text) : normalizeLinesFromText(data.text || "");
  if (!blocks.length) {
    lines.forEach((text, i) => {
      currentSection = detectSectionName(text, currentSection);
      const lineNum = i + 1;
      const nodeId = `N${String(lineNum).padStart(3, "0")}`;
      blocks.push({
        node_id: nodeId,
        line_number: lineNum,
        page_number: 1,
        section: currentSection,
        text,
        kind: "line",
      });
      nodeMap[lineNum] = {
        kind: "pdf_line",
        refId: `p:1:l:${lineNum}`,
        nodeId,
        section: currentSection,
        pageNumber: 1,
      };
    });
  }

  return {
    lines,
    rawText: lines.join("\n"),
    sourceType: "pdf",
    ext: ".pdf",
    mimeType: "application/pdf",
    nodeMap,
    layoutSnapshot: {
      source_type: "pdf",
      page_count: pages.length || data.numpages || 1,
      blocks,
    },
  };
}

function parseTxtWithLayout(buffer) {
  const rawText = buffer.toString("utf8");
  const lines = normalizeLinesFromText(rawText);
  let currentSection = "header";
  const nodeMap = {};
  const blocks = lines.map((text, i) => {
    currentSection = detectSectionName(text, currentSection);
    const lineNum = i + 1;
    const nodeId = `N${String(lineNum).padStart(3, "0")}`;
    nodeMap[lineNum] = {
      kind: "txt_line",
      refId: `l:${lineNum}`,
      nodeId,
      section: currentSection,
    };
    return {
      node_id: nodeId,
      line_number: lineNum,
      page_number: 1,
      section: currentSection,
      text,
      kind: "line",
    };
  });

  return {
    lines,
    rawText,
    sourceType: "txt",
    ext: ".txt",
    mimeType: "text/plain; charset=utf-8",
    nodeMap,
    layoutSnapshot: {
      source_type: "txt",
      page_count: 1,
      blocks,
    },
  };
}

async function parseUploadedFile({ buffer, originalname }) {
  const name = (originalname || "").toLowerCase();
  if (name.endsWith(".docx")) {
    return await parseDocxWithLayout(buffer);
  }
  if (name.endsWith(".pdf")) {
    return await extractPdfWithLayout(buffer);
  }
  if (name.endsWith(".txt")) {
    return parseTxtWithLayout(buffer);
  }
  const err = new Error("Unsupported file type. Upload .docx, .pdf, or .txt.");
  err.status = 400;
  throw err;
}

module.exports = {
  normalizeLinesFromText,
  locateDocxParagraphs,
  extractPdfLines: async (buffer) => (await extractPdfWithLayout(buffer)).lines,
  parseUploadedFile,
};
