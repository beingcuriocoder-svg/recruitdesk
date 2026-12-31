const crypto = require("node:crypto");

// Sidecar Document Vault keeping original uploaded file bytes, MIME/ext, and nodeMap
// keyed by docId (aliased as layout_id for backward compatibility) so AI text-line
// extraction never mutates and original layout survives export.
function createLayoutStore() {
  const entries = new Map();

  return {
    save({ orgId, sourceType, mimeType, ext, originalBuffer, layoutSnapshot, nodeMap }) {
      const docId = crypto.randomUUID();
      entries.set(docId, {
        doc_id: docId,
        layout_id: docId,
        org_id: orgId || "default",
        source_type: sourceType,
        mime_type: mimeType || "",
        ext: ext || (sourceType ? `.${sourceType}` : ""),
        original_buffer: originalBuffer ? Buffer.from(originalBuffer) : null,
        layout_snapshot: layoutSnapshot || null,
        node_map: nodeMap || {},
        created_at: new Date().toISOString(),
      });
      return docId;
    },

    get(docId, orgId) {
      if (!docId) return null;
      const entry = entries.get(docId);
      if (!entry) return null;
      if (orgId && entry.org_id !== orgId) return null;
      return entry;
    },

    delete(docId) {
      entries.delete(docId);
    },
  };
}

module.exports = { createLayoutStore };
