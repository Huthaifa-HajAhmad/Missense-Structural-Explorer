import { geneDiseaseResponseSchema, diseaseFrameKey, type DiseaseFrame, type ContextProvenance } from '../../../src/shared/diseaseFrame.ts';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { governedFetch } from "../infra/http-client.ts";

const provenanceSchema = geneDiseaseResponseSchema.shape.provenance.unwrap();
const detachSlice = (s: string): string => (s.length >= 13 ? Buffer.from(s).toString() : s);

export const GENCC_DOWNLOAD_URL = 'https://thegencc.org/download/action/submissions-export-csv';
export const genccSnapshotSchema = z.object({
  schemaVersion: z.literal(1), provenance: provenanceSchema,
  rowCount: z.number().int().positive(), genes: z.record(z.string(), z.array(geneDiseaseResponseSchema.shape.frames.element)),
}).superRefine((snapshot, ctx) => {
  const frames = new Set<string>(); const assertions = new Set<string>(); let count = 0;
  for (const [gene, list] of Object.entries(snapshot.genes)) for (const frame of list) {
    if (frame.geneSymbol !== gene || frame.key !== diseaseFrameKey(frame.geneId, frame.diseaseId, frame.inheritance.id) || frames.has(frame.key) || !frame.validity.length) {
      ctx.addIssue({ code: 'custom', message: 'GenCC frame index or identity mismatch' });
    }
    frames.add(frame.key);
    for (const assertion of frame.validity) {
      if (assertions.has(assertion.id)) ctx.addIssue({ code: 'custom', message: 'Duplicate GenCC assertion identity' });
      assertions.add(assertion.id); count++;
    }
  }
  if (count !== snapshot.rowCount) ctx.addIssue({ code: 'custom', message: 'GenCC assertion count mismatch' });
});

/**
 * Download and validate the current GenCC export. `release` is the export's own Last-Modified date
 * (GenCC regenerates it weekly), so the tab can say which export it read rather than "not reported".
 */
export async function downloadGenccSnapshot() {
  const response = await governedFetch(GENCC_DOWNLOAD_URL, { signal: AbortSignal.timeout(90000), headers: { Accept: 'text/csv' } });
  if (!response.ok) throw new Error(`GenCC HTTP ${response.status}`);
  if (!(response.headers.get('content-type') ?? '').includes('text/csv')) throw new Error('GenCC did not return CSV');
  const modified = Date.parse(response.headers.get('last-modified') ?? '');
  const payload = await response.text();
  return genccSnapshotFromPayload(payload, 'download', Number.isNaN(modified) ? null : `Export of ${new Date(modified).toISOString().slice(0, 10)}`);
}
export function genccSnapshotFromPayload(payload: string, basis: 'download' | 'local-import', release: string | null = null) {
  return buildGenccSnapshot(payload, { source: 'GenCC', url: GENCC_DOWNLOAD_URL, licence: 'CC0 1.0', release,
    retrievedAt: new Date().toISOString(), sha256: createHash('sha256').update(payload).digest('hex'), timestampBasis: basis });
}

/**
 * Slice-based RFC4180 row visitor supporting embedded CR/LF/CRLF and doubled quotes without
 * line-splitting or per-character string concatenation. When `detachAll` is false, the caller
 * owns detaching any slices it retains and must not keep references to the reused `row` array.
 */
function scanCsvRows(text: string, startOffset: number, detachAll: boolean, onRow: (row: string[]) => void): void {
  const len = text.length;
  let row: string[] = [];
  let rowHasNonEmpty = false;
  let segStart = startOffset;
  let acc = '';
  let hasAcc = false;
  let quoted = false;
  let closedQuote = false;
  const finalizeField = (end: number): string => {
    const seg = text.slice(segStart, end);
    const value = hasAcc ? acc + seg : seg;
    return detachAll ? detachSlice(value) : value;
  };
  for (let i = startOffset; i < len; i++) {
    const c = text.charCodeAt(i);
    if (closedQuote && c !== 44 && c !== 10 && c !== 13) throw new Error('Invalid CSV text after closing quote');
    if (c === 34) {
      if (quoted && text.charCodeAt(i + 1) === 34) {
        const seg = text.slice(segStart, i);
        acc = hasAcc ? acc + seg + '"' : seg + '"';
        hasAcc = true;
        i++;
        segStart = i + 1;
      } else if (!quoted && (hasAcc || i > segStart)) {
        throw new Error('Invalid CSV quote');
      } else if (!quoted) {
        quoted = true;
        segStart = i + 1;
      } else {
        closedQuote = true;
        quoted = false;
      }
    } else if (c === 44 && !quoted) {
      const value = finalizeField(closedQuote ? i - 1 : i);
      if (value.length > 0) rowHasNonEmpty = true;
      row.push(value);
      segStart = i + 1;
      acc = '';
      hasAcc = false;
      closedQuote = false;
    } else if ((c === 10 || c === 13) && !quoted) {
      const value = finalizeField(closedQuote ? i - 1 : i);
      if (value.length > 0) rowHasNonEmpty = true;
      row.push(value);
      if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
      if (rowHasNonEmpty) onRow(row);
      if (detachAll && rowHasNonEmpty) row = [];
      else row.length = 0;
      rowHasNonEmpty = false;
      segStart = i + 1;
      acc = '';
      hasAcc = false;
      closedQuote = false;
    }
  }
  if (quoted) throw new Error('Truncated CSV quoted field');
  const lastField = finalizeField(closedQuote ? len - 1 : len);
  if (lastField.length > 0 || row.length > 0) {
    row.push(lastField);
    onRow(row);
    if (!detachAll) row.length = 0;
  }
}

/** RFC4180 quoted fields, including embedded newlines and doubled quotes; no line-splitting. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  scanCsvRows(text, 0, true, (row) => {
    rows.push(row);
  });
  return rows;
}

export function buildGenccSnapshot(csv: string, provenance: ContextProvenance): z.infer<typeof genccSnapshotSchema> {
  const startOffset = csv.charCodeAt(0) === 0xfeff ? 1 : 0;
  const required = [
    'uuid', 'gene_curie', 'gene_symbol', 'disease_curie', 'disease_title',
    'moi_curie', 'moi_title', 'classification_title', 'submitter_title', 'submitter_curie',
  ];
  const genes: Record<string, DiseaseFrame[]> = Object.create(null);
  const frames = new Map<string, DiseaseFrame>();
  const assertionIds = new Set<string>();
  const internPool = new Map<string, string>();
  const intern = (s: string): string => {
    if (s.length < 13) return s;
    const cached = internPool.get(s);
    if (cached !== undefined) return cached;
    const detached = Buffer.from(s).toString();
    internPool.set(detached, detached);
    return detached;
  };
  let headerSeen = false;
  let headerLen = 0;
  let rowCount = 0;
  let idxUuid = -1;
  let idxGeneId = -1;
  let idxGene = -1;
  let idxDiseaseId = -1;
  let idxDiseaseTitle = -1;
  let idxMoi = -1;
  let idxMoiTitle = -1;
  let idxLevel = -1;
  let idxSubmitter = -1;
  let idxSubmitterId = -1;
  let idxXref = -1;
  let idxDate = -1;
  let idxReportUrl = -1;
  scanCsvRows(csv, startOffset, false, (row) => {
    if (!headerSeen) {
      if (required.some(name => !row.includes(name)) || new Set(row).size !== row.length) {
        throw new Error('GenCC CSV schema changed');
      }
      headerSeen = true;
      headerLen = row.length;
      idxUuid = row.indexOf('uuid');
      idxGeneId = row.indexOf('gene_curie');
      idxGene = row.indexOf('gene_symbol');
      idxDiseaseId = row.indexOf('disease_curie');
      idxDiseaseTitle = row.indexOf('disease_title');
      idxMoi = row.indexOf('moi_curie');
      idxMoiTitle = row.indexOf('moi_title');
      idxLevel = row.indexOf('classification_title');
      idxSubmitter = row.indexOf('submitter_title');
      idxSubmitterId = row.indexOf('submitter_curie');
      idxXref = row.indexOf('disease_original_curie');
      idxDate = row.indexOf('submitted_as_date');
      idxReportUrl = row.indexOf('submitted_as_public_report_url');
      return;
    }
    if (row.length !== headerLen) throw new Error('GenCC CSV row has wrong column count');
    const rawGeneId = row[idxGeneId].trim();
    const rawGene = row[idxGene].trim();
    const rawDiseaseId = row[idxDiseaseId].trim();
    const rawMoi = row[idxMoi].trim();
    const rawUuid = row[idxUuid].trim();
    if (!/^HGNC:\d+$/.test(rawGeneId) || !rawGene || rawGene === '__proto__' || !rawDiseaseId || !rawMoi || !rawUuid) {
      throw new Error('GenCC assertion lacks identity');
    }
    const uuid = detachSlice(rawUuid);
    if (assertionIds.has(uuid)) throw new Error('Duplicate GenCC assertion identity');
    assertionIds.add(uuid);
    const geneId = intern(rawGeneId);
    const gene = intern(rawGene);
    const diseaseId = intern(rawDiseaseId);
    const moi = intern(rawMoi);
    const key = diseaseFrameKey(geneId, diseaseId, moi);
    let frame = frames.get(key);
    if (frame && frame.geneSymbol !== gene) throw new Error('GenCC gene symbol conflicts within a stable frame');
    if (!frame) {
      frame = {
        key,
        geneId,
        geneSymbol: gene,
        diseaseId,
        label: intern(row[idxDiseaseTitle].trim()),
        xrefs: [],
        inheritance: { id: moi, label: intern(row[idxMoiTitle].trim()) },
        validity: [],
        mechanisms: [],
        suggestedSystems: [],
      };
      frames.set(key, frame);
      (genes[gene] ??= []).push(frame);
    }
    if (idxXref >= 0) {
      const rawXref = row[idxXref].trim();
      if (rawXref && rawXref !== diseaseId) {
        const xref = intern(rawXref);
        if (!frame.xrefs.includes(xref)) frame.xrefs.push(xref);
      }
    }
    // Never copy original/submitted OMIM narrative, notes or labels into the snapshot.
    const rawDate = idxDate >= 0 ? row[idxDate].trim() : '';
    const rawReportUrl = idxReportUrl >= 0 ? row[idxReportUrl].trim() : '';
    frame.validity.push({
      id: uuid,
      level: intern(row[idxLevel].trim()),
      submitter: intern(row[idxSubmitter].trim()),
      submitterId: intern(row[idxSubmitterId].trim()),
      evaluatedAt: rawDate ? intern(rawDate) : null,
      reportUrl: /^https?:\/\//.test(rawReportUrl) ? detachSlice(rawReportUrl) : null,
    });
    rowCount++;
  });
  if (!headerSeen) throw new Error('GenCC CSV schema changed');
  const parsedProvenance = provenanceSchema.parse(provenance);
  if (rowCount <= 0) throw new Error('GenCC CSV contains no assertions');
  for (const list of Object.values(genes)) {
    list.sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
  }
  return { schemaVersion: 1, provenance: parsedProvenance, rowCount, genes: { ...genes } };
}
