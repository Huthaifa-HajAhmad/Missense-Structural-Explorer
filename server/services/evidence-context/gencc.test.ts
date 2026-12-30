import { describe, expect, it, vi } from 'vitest';
import { parseCsv, buildGenccSnapshot, genccSnapshotSchema } from './gencc';
const provenance = { source: 'GenCC', url: 'https://thegencc.org/download', licence: 'CC0', release: null, retrievedAt: '2026-10-06', sha256: 'a'.repeat(64) };
const header = 'uuid,gene_curie,gene_symbol,disease_curie,disease_title,moi_curie,moi_title,classification_title,submitter_title,submitter_curie,disease_original_curie,submitted_as_date,submitted_as_public_report_url\n';
const row = (id: string, moi: string, level: string) => `${id},HGNC:1,TEST,MONDO:0000001,Example,${moi},Inheritance,${level},Submitter,GENCC:1,OMIM:123456,2026-01-01,https://example.org/report\n`;
const minimalHeader = 'uuid,gene_curie,gene_symbol,disease_curie,disease_title,moi_curie,moi_title,classification_title,submitter_title,submitter_curie\n';
const minimalRow = (id: string, gene = 'TEST', disease = 'MONDO:0000001', moi = 'HP:0000006', level = 'Strong') =>
  `${id},HGNC:1,${gene},${disease},Example,${moi},Inheritance,${level},Submitter,GENCC:1\n`;
describe('GenCC import identity and provenance', () => {
  it('rejects misplaced evidence, inconsistent frame keys, duplicate assertions and false counts in installed JSON', () => {
    const snapshot = buildGenccSnapshot(header + row('1', 'HP:0000006', 'Strong'), provenance);
    expect(() => genccSnapshotSchema.parse({ ...snapshot, genes: { OTHER: snapshot.genes.TEST } })).toThrow('index');
    expect(() => genccSnapshotSchema.parse({ ...snapshot, rowCount: 2 })).toThrow('count');
    expect(() => genccSnapshotSchema.parse({ ...snapshot, genes: { TEST: [{ ...snapshot.genes.TEST[0], key: 'wrong' }] } })).toThrow('identity');
    expect(() => genccSnapshotSchema.parse({ ...snapshot, rowCount: 2, genes: { TEST: [{ ...snapshot.genes.TEST[0], validity: [...snapshot.genes.TEST[0].validity, ...snapshot.genes.TEST[0].validity] }] } })).toThrow('Duplicate');
    expect(() => buildGenccSnapshot(header.replace('uuid,', 'uuid,uuid,') + row('1', 'HP:0000006', 'Strong'), provenance)).toThrow('schema');
    expect(() => buildGenccSnapshot(header + row('1', 'HP:0000006', 'Strong') + row('2', 'HP:0000006', 'Strong').replace(',TEST,', ',OTHER,'), provenance)).toThrow('conflicts');
  });
  it('preserves quoted commas, quotes and embedded newlines', () => {
    expect(parseCsv('a,b\r\n"comma, and ""quote""","multi\nline"\r\n')).toEqual([['a', 'b'], ['comma, and "quote"', 'multi\nline']]);
    expect(() => parseCsv('"unfinished')).toThrow('Truncated');
    expect(() => parseCsv('"quoted"unexpected,b')).toThrow('closing quote');
  });
  it('keeps different inheritance frames and all conflicting submitters', () => {
    const snapshot = buildGenccSnapshot(header + row('1', 'HP:0000006', 'Strong') + row('2', 'HP:0000006', 'Refuted Evidence') + row('3', 'HP:0000007', 'Limited'), provenance);
    expect(snapshot.genes.TEST).toHaveLength(2);
    expect(snapshot.genes.TEST[0].validity.map(a => a.level)).toEqual(['Strong', 'Refuted Evidence']);
    expect(snapshot.rowCount).toBe(3);
    expect(snapshot.genes.TEST[0].xrefs).toEqual(['OMIM:123456']);
    expect(snapshot.provenance.release).toBeNull();
  });
  it('fails on schema drift, malformed rows and duplicate assertion IDs', () => {
    expect(() => buildGenccSnapshot('gene_symbol\nTEST', provenance)).toThrow('schema changed');
    expect(() => buildGenccSnapshot(header + '1,2', provenance)).toThrow('column count');
    expect(() => buildGenccSnapshot(header + row('1', 'HP:1', 'Strong') + row('1', 'HP:1', 'Strong'), provenance)).toThrow('Duplicate');
  });
  it('validates provenance without calling genccSnapshotSchema.parse on the built tree', () => {
    const parseSpy = vi.spyOn(genccSnapshotSchema, 'parse');
    let snap: ReturnType<typeof buildGenccSnapshot>;
    try {
      snap = buildGenccSnapshot(header + row('1', 'HP:0000006', 'Strong'), provenance);
      expect(parseSpy).toHaveBeenCalledTimes(0);
    } finally {
      parseSpy.mockRestore();
    }
    expect(genccSnapshotSchema.parse(snap)).toEqual(snap);
  });
  it('matches RFC4180 blank-line, EOF, embedded-newline, BOM, long-slice, and invalid-quote edge cases', () => {
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('\n\r\n\r')).toEqual([]);
    expect(parseCsv('""')).toEqual([]);
    expect(parseCsv('""\n')).toEqual([]);
    expect(parseCsv(',,\n')).toEqual([]);
    expect(parseCsv(',,\r\n')).toEqual([]);
    expect(parseCsv(',,')).toEqual([['', '', '']]);
    expect(parseCsv('a,b,')).toEqual([['a', 'b', '']]);
    expect(parseCsv('a,b,\r\n')).toEqual([['a', 'b', '']]);
    expect(parseCsv('   \n')).toEqual([['   ']]);
    expect(parseCsv('a,b\rc,d\r')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(parseCsv('"embedded\r\ncrlf","bare\rcr","""""",end')).toEqual([['embedded\r\ncrlf', 'bare\rcr', '""', 'end']]);
    expect(parseCsv('\uFEFFa,b\n1,2')).toEqual([['\uFEFFa', 'b'], ['1', '2']]);
    expect(
      parseCsv('unquoted_long_cell_123,"long ""quoted"" value >= 13 chars","Sjögren-Larsson syndrome narrative"'),
    ).toEqual([['unquoted_long_cell_123', 'long "quoted" value >= 13 chars', 'Sjögren-Larsson syndrome narrative']]);
    expect(() => parseCsv('a"b,c')).toThrow('Invalid CSV quote');
    expect(() => parseCsv('\uFEFF"a",b')).toThrow('Invalid CSV quote');
    expect(() => parseCsv('"""')).toThrow('Truncated CSV quoted field');
  });
  it('handles BOM, blank lines, minimal 10-column headers, non-HTTP report URLs, and prototype-named genes', () => {
    const quotedBomCsv = '\uFEFF\n\r\n' + header.replace('uuid,', '"uuid",') + ',,,,,,,,,,,,\r\n'
      + row('1', 'HP:0000006', 'Strong')
      + '\n\r\n'
      + row('2', 'HP:0000007', 'Limited').replace('https://example.org/report', 'ftp://example.org/r')
      + row('3', 'HP:0000008', 'Moderate').replace('https://example.org/report', 'http://example.org/http-report')
      + row('4', 'HP:0000009', 'Limited').replace('https://example.org/report', 'javascript:alert(1)');
    const bomSnap = buildGenccSnapshot(quotedBomCsv, provenance);
    expect(bomSnap.rowCount).toBe(4);
    expect(bomSnap.genes.TEST.flatMap(f => f.validity.map(a => a.reportUrl))).toEqual([
      'https://example.org/report',
      null,
      'http://example.org/http-report',
      null,
    ]);
    expect(() => buildGenccSnapshot('\uFEFF\uFEFF' + header + row('1', 'HP:0000006', 'Strong'), provenance)).toThrow('GenCC CSV schema changed');
    expect(() => buildGenccSnapshot(' ' + header + row('1', 'HP:0000006', 'Strong'), provenance)).toThrow('GenCC CSV schema changed');
    expect(() => buildGenccSnapshot('', provenance)).toThrow('GenCC CSV schema changed');
    expect(() => buildGenccSnapshot('\n\r\n', provenance)).toThrow('GenCC CSV schema changed');

    const minSnap = buildGenccSnapshot(
      minimalHeader + minimalRow('1', 'constructor') + minimalRow('2', 'toString', 'MONDO:0000002') + minimalRow('3', 'valueOf', 'MONDO:0000003'),
      provenance,
    );
    expect(Object.getPrototypeOf(minSnap.genes)).toBe(Object.prototype);
    expect(Object.keys(minSnap)).toEqual(['schemaVersion', 'provenance', 'rowCount', 'genes']);
    expect(Object.hasOwn(minSnap.genes, 'constructor')).toBe(true);
    const constructorFrame = Object.entries(minSnap.genes).find(([gene]) => gene === 'constructor')![1][0];
    expect(Object.keys(constructorFrame)).toEqual([
      'key',
      'geneId',
      'geneSymbol',
      'diseaseId',
      'label',
      'xrefs',
      'inheritance',
      'validity',
      'mechanisms',
      'suggestedSystems',
    ]);
    expect(Object.hasOwn(constructorFrame, 'selectionSource')).toBe(false);
    expect(constructorFrame.xrefs).toEqual([]);
    expect(constructorFrame.validity[0].evaluatedAt).toBeNull();
    expect(constructorFrame.validity[0].reportUrl).toBeNull();
    expect(genccSnapshotSchema.parse(minSnap)).toEqual(minSnap);
  });
  it('rejects header-only CSV, __proto__ gene symbols, and invalid provenance', () => {
    expect(() => buildGenccSnapshot(header, provenance)).toThrow('GenCC CSV contains no assertions');
    expect(() => buildGenccSnapshot(header + '\n\r\n', provenance)).toThrow('GenCC CSV contains no assertions');
    expect(() => buildGenccSnapshot(minimalHeader + minimalRow('1', '__proto__'), provenance)).toThrow('GenCC assertion lacks identity');
    expect(() => buildGenccSnapshot(header + row('1', 'HP:0000006', 'Strong'), { ...provenance, url: 'not-a-url' })).toThrow();
    expect(() => buildGenccSnapshot(header + row('1', 'HP:0000006', 'Strong'), { ...provenance, sha256: 'xyz' })).toThrow();
  });
});
