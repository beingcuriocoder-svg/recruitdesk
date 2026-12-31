const crypto = require("node:crypto");
const JSZip = require("jszip");
const sanitizeHtml = require("sanitize-html");
const PDFDocument = require("pdfkit");
const { Document, Packer, Paragraph, HeadingLevel, TextRun, Table, TableRow, TableCell, WidthType } = require("docx");
const { locateDocxParagraphs } = require("./parser");

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function escapeXml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// Strip all editor/sync/highlight classes and data attributes before rendering exports,
// while preserving rich formatting (headings, bold, italic, underline, lists, tables).
function sanitizeCleanHtml(rawHtml) {
  return sanitizeHtml(String(rawHtml || ""), {
    allowedTags: [
      "h1", "h2", "h3", "h4", "p", "ul", "ol", "li",
      "strong", "b", "em", "i", "u", "br", "hr", "div", "span",
      "table", "thead", "tbody", "tr", "th", "td",
    ],
    allowedAttributes: {
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
    },
    transformTags: {
      div: "p",
    },
  });
}

function htmlToPlainLines(cleanHtml) {
  return cleanHtml
    .replace(/<\/(h[1-4]|p|li)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function wrapFullHtmlDocument(cleanBodyHtml) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Tailored Resume</title>
<style>
  body { font-family: Georgia, "Times New Roman", serif; max-width: 780px; margin: 36px auto; padding: 0 24px; color: #1e1b18; line-height: 1.5; font-size: 11pt; }
  h1 { font-size: 20pt; margin: 0 0 6px; }
  h2 { font-size: 12pt; text-transform: uppercase; letter-spacing: 0.04em; border-bottom: 1px solid #cbd5e1; padding-bottom: 2px; margin: 16px 0 6px; color: #2f4534; }
  h3 { font-size: 11pt; margin: 10px 0 4px; }
  p { margin: 0 0 6px; }
  ul, ol { margin: 4px 0 8px 20px; padding: 0; }
  li { margin-bottom: 4px; }
</style>
</head>
<body>
${cleanBodyHtml}
</body>
</html>`;
}

function renderPdfBuffer(lines) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 54, size: "A4" });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    lines.forEach((line, idx) => {
      if (idx === 0) {
        doc.font("Helvetica-Bold").fontSize(18).fillColor("#1e1b18").text(line);
        doc.moveDown(0.4);
      } else if (
        line.length < 40 &&
        /^(executive\s+summary|summary|experience|core\s+skills|skills|education|certifications?)/i.test(line)
      ) {
        doc.moveDown(0.4);
        doc.font("Helvetica-Bold").fontSize(11).fillColor("#35503b").text(line.toUpperCase());
        doc.moveTo(doc.x, doc.y + 1).lineTo(540, doc.y + 1).strokeColor("#cbd5e1").stroke();
        doc.moveDown(0.35);
      } else {
        doc.font("Helvetica").fontSize(10.5).fillColor("#1e1b18").text(line, { lineGap: 2 });
        doc.moveDown(0.2);
      }
    });

    doc.end();
  });
}

// Replaces text runs inside an existing <w:p> while preserving <w:pPr>, <w:rPr>, fonts, colors, spacing, etc.
function replaceParagraphTextXml(pXml, newText) {
  let replacedFirst = false;
  const escaped = escapeXml(newText);
  const updated = pXml.replace(/<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>/g, () => {
    if (!replacedFirst) {
      replacedFirst = true;
      return `<w:t xml:space="preserve">${escaped}</w:t>`;
    }
    return `<w:t xml:space="preserve"></w:t>`;
  });
  if (replacedFirst) return updated;

  // Paragraph had no <w:t> node: insert a clean run right before </w:p>
  return pXml.replace(
    /<\/w:p>$/,
    `<w:r><w:t xml:space="preserve">${escaped}</w:t></w:r></w:p>`
  );
}

// Finds the nearest bullet paragraph (<w:numPr>) to clone so numbering/indentation stays intact on insert_after.
function findNearestBulletXml(located, originalXml, anchorIndex) {
  let best = null;
  let bestDist = Infinity;
  for (const para of located) {
    if (!para.is_list) continue;
    const dist = Math.abs(para.p_index - anchorIndex);
    if (dist < bestDist) {
      bestDist = dist;
      best = para;
    }
  }
  return best ? originalXml.slice(best.start, best.end) : null;
}

// Patches an uploaded .DOCX ZIP in-place so styles, fonts, margins, headers/footers, and tables stay intact.
async function patchDocxInPlace({ originalBuffer, layoutSnapshot, editedResumeLines, appliedPatches = [] }) {
  const zip = await JSZip.loadAsync(originalBuffer);
  const docFile = zip.file("word/document.xml");
  if (!docFile) {
    return generateCleanDocxBuffer(editedResumeLines || []);
  }

  const originalXml = await docFile.async("string");
  const located = locateDocxParagraphs(originalXml);
  const snapshotBlocks = layoutSnapshot?.blocks || [];

  // Map p_index -> replacement text and optional insert_after items ({ text, isNew })
  const replacements = new Map();
  const insertions = new Map();

  // Prefer explicit appliedPatches keyed by nodeRef / node_id / line_number so untouched paragraphs stay byte-identical
  if (Array.isArray(appliedPatches) && appliedPatches.length > 0) {
    for (const p of appliedPatches) {
      const refIdx =
        p.nodeRef?.refId && /^p:(\d+)$/.test(p.nodeRef.refId)
          ? parseInt(p.nodeRef.refId.slice(2), 10)
          : null;
      const targetNode =
        (refIdx !== null && snapshotBlocks.find((b) => b.p_index === refIdx)) ||
        (p.node_id && snapshotBlocks.find((b) => b.node_id === p.node_id)) ||
        (p.nodeRef?.nodeId && snapshotBlocks.find((b) => b.node_id === p.nodeRef.nodeId)) ||
        snapshotBlocks.find((b) => b.line_number === (p.target_line || p.line_number));
      if (!targetNode) continue;
      const newText = String(p.after_text ?? p.proposed_text ?? p.after ?? "").trim();
      if (!newText) continue;

      if (p.action === "insert_after") {
        if (!insertions.has(targetNode.p_index)) insertions.set(targetNode.p_index, []);
        insertions.get(targetNode.p_index).push({ text: newText, isNew: (p.change_type || p.kind) === "new" });
      } else {
        replacements.set(targetNode.p_index, newText);
      }
    }
  } else if (Array.isArray(editedResumeLines) && editedResumeLines.length > 0) {
    const shared = Math.min(snapshotBlocks.length, editedResumeLines.length);
    for (let i = 0; i < shared; i++) {
      const orig = snapshotBlocks[i].text.trim();
      const next = String(editedResumeLines[i] || "").trim();
      if (next && next !== orig) {
        replacements.set(snapshotBlocks[i].p_index, next);
      }
    }
    if (editedResumeLines.length > snapshotBlocks.length && snapshotBlocks.length > 0) {
      const lastBlock = snapshotBlocks[snapshotBlocks.length - 1];
      const extras = editedResumeLines.slice(snapshotBlocks.length).map((l) => String(l || "").trim()).filter(Boolean);
      if (extras.length) {
        insertions.set(
          lastBlock.p_index,
          extras.map((text) => ({ text, isNew: true }))
        );
      }
    }
  }

  // Apply replacements & insertions from end to start so byte offsets never shift
  let patchedXml = originalXml;
  const affected = located.filter((p) => replacements.has(p.p_index) || insertions.has(p.p_index));
  affected.sort((a, b) => b.start - a.start);

  for (const para of affected) {
    const origSlice = patchedXml.slice(para.start, para.end);
    let replacement = replacements.has(para.p_index)
      ? replaceParagraphTextXml(origSlice, replacements.get(para.p_index))
      : origSlice;

    if (insertions.has(para.p_index)) {
      const nearestBulletXml = findNearestBulletXml(located, originalXml, para.p_index);
      const extraParas = insertions
        .get(para.p_index)
        .map(({ text, isNew }) => {
          const templateXml = isNew && nearestBulletXml ? nearestBulletXml : origSlice;
          return replaceParagraphTextXml(templateXml, text);
        })
        .join("");
      replacement += extraParas;
    }

    patchedXml = patchedXml.slice(0, para.start) + replacement + patchedXml.slice(para.end);
  }

  zip.file("word/document.xml", patchedXml);
  return await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

// Converts inline HTML formatting (<b>/<strong>, <i>/<em>, <u>, punctuation) into docx TextRuns.
function parseInlineRuns(htmlFragment, defaultFormatting = {}) {
  const runs = [];
  const tokenRe = /(<\/?(?:b|strong|i|em|u|br)\s*\/?>)/gi;
  const parts = String(htmlFragment || "").split(tokenRe);
  let bold = Boolean(defaultFormatting.bold);
  let italics = Boolean(defaultFormatting.italics);
  let underline = Boolean(defaultFormatting.underline);

  for (const part of parts) {
    if (!part) continue;
    const tagMatch = part.match(/^<(\/?)(b|strong|i|em|u|br)\s*\/?>$/i);
    if (tagMatch) {
      const closing = tagMatch[1] === "/";
      const tag = tagMatch[2].toLowerCase();
      if (tag === "br") {
        runs.push(new TextRun({ break: 1 }));
      } else if (tag === "b" || tag === "strong") {
        bold = !closing;
      } else if (tag === "i" || tag === "em") {
        italics = !closing;
      } else if (tag === "u") {
        underline = !closing;
      }
      continue;
    }
    const text = part
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, " ");
    if (!text) continue;
    runs.push(
      new TextRun({
        text,
        bold,
        italics,
        underline: underline ? {} : undefined,
        size: defaultFormatting.size || 21,
        color: defaultFormatting.color,
        font: "Calibri",
      })
    );
  }
  return runs.length ? runs : [new TextRun({ text: "" })];
}

// Converts sanitized rich HTML (headings, bold/italic/underline, bullet lists, tables) into a real OOXML .DOCX.
async function generateCleanDocxFromHtml(cleanHtml) {
  const children = [];
  const blockRe = /<(table|h1|h2|h3|h4|li|p)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
  let match;

  while ((match = blockRe.exec(cleanHtml)) !== null) {
    const tag = match[1].toLowerCase();
    const inner = match[2];

    if (tag === "table") {
      const rows = [];
      const rowRe = /<tr(?:\s[^>]*)?>([\s\S]*?)<\/tr>/gi;
      let rm;
      while ((rm = rowRe.exec(inner)) !== null) {
        const cells = [];
        const cellRe = /<(td|th)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
        let cm;
        while ((cm = cellRe.exec(rm[1])) !== null) {
          const isTh = cm[1].toLowerCase() === "th";
          cells.push(
            new TableCell({
              children: [
                new Paragraph({
                  children: parseInlineRuns(cm[2], { bold: isTh, size: 20 }),
                }),
              ],
            })
          );
        }
        if (cells.length) rows.push(new TableRow({ children: cells }));
      }
      if (rows.length) {
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows,
          })
        );
      }
    } else if (tag === "h1") {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          spacing: { after: 120 },
          children: parseInlineRuns(inner, { bold: true, size: 34 }),
        })
      );
    } else if (tag === "h2" || tag === "h3" || tag === "h4") {
      children.push(
        new Paragraph({
          heading: tag === "h2" ? HeadingLevel.HEADING_2 : HeadingLevel.HEADING_3,
          spacing: { before: 180, after: 80 },
          children: parseInlineRuns(inner, { bold: true, size: tag === "h2" ? 23 : 21, color: "35503B" }),
        })
      );
    } else if (tag === "li") {
      children.push(
        new Paragraph({
          spacing: { after: 60 },
          bullet: { level: 0 },
          children: parseInlineRuns(inner, { size: 21 }),
        })
      );
    } else {
      children.push(
        new Paragraph({
          spacing: { after: 80 },
          children: parseInlineRuns(inner, { size: 21 }),
        })
      );
    }
  }

  if (!children.length) {
    children.push(new Paragraph({ children: [new TextRun("(Empty resume)")] }));
  }

  const doc = new Document({
    sections: [{ properties: {}, children }],
  });
  return await Packer.toBuffer(doc);
}

// Generates a real clean OOXML .DOCX using the `docx` library when no uploaded .DOCX template exists.
async function generateCleanDocxBuffer(lines) {
  const safeLines = Array.isArray(lines) && lines.length ? lines : ["(Empty resume)"];
  const children = safeLines.map((line, idx) => {
    const clean = String(line || "").trim();
    if (idx === 0) {
      return new Paragraph({
        heading: HeadingLevel.HEADING_1,
        spacing: { after: 120 },
        children: [new TextRun({ text: clean, bold: true, size: 34, font: "Calibri" })],
      });
    }
    if (
      clean.length < 40 &&
      /^(executive\s+summary|summary|experience|core\s+skills|skills|education|certifications?)/i.test(clean)
    ) {
      return new Paragraph({
        heading: HeadingLevel.HEADING_2,
        spacing: { before: 200, after: 80 },
        children: [new TextRun({ text: clean.toUpperCase(), bold: true, size: 22, color: "35503B", font: "Calibri" })],
      });
    }
    const isBullet = /^[•\-*]\s+/.test(clean);
    return new Paragraph({
      spacing: { after: 80 },
      bullet: isBullet ? { level: 0 } : undefined,
      children: [new TextRun({ text: isBullet ? clean.replace(/^[•\-*]\s+/, "") : clean, size: 21, font: "Calibri" })],
    });
  });

  const doc = new Document({
    sections: [{ properties: {}, children }],
  });
  return await Packer.toBuffer(doc);
}

async function renderExportArtifact({ format, html, htmlSnapshot, plainText, layoutEntry, editedResumeLines, appliedPatches }) {
  const sourceHtml = htmlSnapshot && String(htmlSnapshot).trim() ? htmlSnapshot : html;
  const rawHtml =
    sourceHtml && String(sourceHtml).trim()
      ? sourceHtml
      : String(plainText || "")
          .split(/\n+/)
          .filter(Boolean)
          .map((l) => `<p>${l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`)
          .join("\n");

  const cleanBody = sanitizeCleanHtml(rawHtml);
  const lines = Array.isArray(editedResumeLines) && editedResumeLines.length
    ? editedResumeLines.map((l) => String(l || "").trim()).filter(Boolean)
    : htmlToPlainLines(cleanBody);
  const cleanTxt = lines.join("\n");

  let bytes;
  let contentType;
  let filename;
  let layoutMode = "rebuilt_clean";
  let layoutNote = "Rebuilt cleanly from approved resume text.";

  const hasPatchEdits = Array.isArray(appliedPatches) && appliedPatches.length > 0;
  const hasRichHtml = Boolean(sourceHtml && /<(?:table|ul|ol|b|strong|i|em|u)\b/i.test(cleanBody));

  if (format === "txt") {
    bytes = Buffer.from(cleanTxt, "utf8");
    contentType = "text/plain; charset=utf-8";
    filename = "tailored_resume.txt";
  } else if (format === "html") {
    bytes = Buffer.from(wrapFullHtmlDocument(cleanBody), "utf8");
    contentType = "text/html; charset=utf-8";
    filename = "tailored_resume.html";
  } else if (format === "docx") {
    if (layoutEntry?.source_type === "docx" && layoutEntry.original_buffer) {
      bytes = await patchDocxInPlace({
        originalBuffer: layoutEntry.original_buffer,
        layoutSnapshot: layoutEntry.layout_snapshot,
        editedResumeLines: lines,
        appliedPatches,
      });
      layoutMode = "preserved_docx";
      layoutNote = "Original .DOCX template preserved in-place (styles, margins, tables, headers/footers intact).";
    } else if (hasRichHtml) {
      bytes = await generateCleanDocxFromHtml(cleanBody);
      layoutMode = "rebuilt_rich_docx";
      layoutNote = "Generated OOXML .DOCX preserving rich HTML headings, bold/italic/underline, lists, and tables.";
    } else {
      bytes = await generateCleanDocxBuffer(lines);
      layoutMode = "rebuilt_clean";
      layoutNote = "No uploaded .DOCX template found; rebuilt cleanly into OOXML .DOCX.";
    }
    contentType = DOCX_MIME;
    filename = "tailored_resume.docx";
  } else if (format === "pdf") {
    if (layoutEntry?.source_type === "pdf" && layoutEntry.original_buffer && !hasPatchEdits) {
      bytes = Buffer.from(layoutEntry.original_buffer);
      layoutMode = "verbatim_pdf";
      layoutNote = "Original uploaded .PDF preserved verbatim (no edits applied).";
    } else {
      bytes = await renderPdfBuffer(lines.length ? lines : ["(Empty resume)"]);
      layoutMode = "rebuilt_clean";
      layoutNote =
        layoutEntry?.source_type === "pdf"
          ? "Edits applied — rebuilt clean .PDF without highlight markup."
          : "Rebuilt clean .PDF from approved resume text.";
    }
    contentType = "application/pdf";
    filename = "tailored_resume.pdf";
  } else {
    const err = new Error(`Unsupported export format: ${format}. Supported: pdf, docx, html, txt.`);
    err.status = 400;
    throw err;
  }

  const contentSha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  return { bytes, contentType, filename, contentSha256, layoutMode, layoutNote };
}

function signDownloadToken({ exportId, orgId, secret, ttlSeconds = 900 }) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${exportId}.${orgId}.${exp}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${exp}.${sig}`;
}

function verifyDownloadToken({ exportId, orgId, token, secret }) {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const exp = parseInt(parts[0], 10);
  if (!exp || exp < Math.floor(Date.now() / 1000)) return false;

  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${exportId}.${orgId}.${exp}`)
    .digest("base64url");

  const a = Buffer.from(parts[1]);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  DOCX_MIME,
  sanitizeCleanHtml,
  htmlToPlainLines,
  patchDocxInPlace,
  generateCleanDocxFromHtml,
  generateCleanDocxBuffer,
  renderExportArtifact,
  signDownloadToken,
  verifyDownloadToken,
};
