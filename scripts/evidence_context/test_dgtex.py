import gzip
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape
from dgtex import COHORTS, build_snapshot, donor_medians, public_manifest

def workbook(file, rows):
    xml = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    for i, row in enumerate(rows, 1):
        xml += f'<row r="{i}">' + ''.join(f'<c r="{chr(65+j)}{i}" t="inlineStr"><is><t>{escape(str(v))}</t></is></c>' for j, v in enumerate(row)) + '</row>'
    xml += '</sheetData></worksheet>'
    with zipfile.ZipFile(file, 'w') as archive:
        archive.writestr('xl/worksheets/sheet1.xml', xml)

def dictionary():
    return [{'VARNAME': 'AGECOHORT', 'ACCESS': 'Open', **{f'v{k}': f'{k}={v}' for k, v in COHORTS.items()}}]

MATRIX = '#1.2\n1\t3\nName\tDescription\tS1\tS2\tS3\nENSG00000000001.1\tTEST\t0\t0\t10\n'

def sample_rows():
    return [dict(SAMPLE_ID=s, SUBJECT_ID=d, SMAFRZE=status, SMTSD='Liver', SMTSDUBRID='UBERON:0002107')
            for s, d, status in [('S1','D1','RNASEQ'), ('S2','D1','RNASEQ'), ('S3','D2','RNASEQ'), ('S4','D2','EXCLUDE'), ('S5','D2','WGS')]]

def subject_rows():
    return [{'SUBJECT_ID':'D1','AGECOHORT':'1'}, {'SUBJECT_ID':'D2','AGECOHORT':'1'}]

def write_inputs(root):
    """The four public files, small but complete, written under `root`."""
    paths = {k:root/(k+'.xlsx' if k != 'tpm' else k+'.gz') for k in ['samples','subjects','dictionary','tpm']}
    header = ['SAMPLE_ID','SUBJECT_ID','SMAFRZE','SMTSD','SMTSDUBRID']
    workbook(paths['samples'], [header] + [[r[k] for k in header] for r in sample_rows()])
    workbook(paths['subjects'], [['SUBJECT_ID','AGECOHORT']] + [[r['SUBJECT_ID'],r['AGECOHORT']] for r in subject_rows()])
    workbook(paths['dictionary'], [['VARNAME','ACCESS','VALUES','C2','C3','C4'], ['AGECOHORT','Open']+[f'{k}={v}' for k,v in COHORTS.items()]])
    with gzip.open(paths['tpm'], 'wt') as out: out.write(MATRIX)
    return paths

class DevelopmentalImportTests(unittest.TestCase):
    def setUp(self):
        self.samples = sample_rows()
        self.subjects = subject_rows()

    def test_donor_repeats_do_not_weight_the_median_and_zero_is_measured(self):
        coverage, groups, counts = public_manifest(self.samples, self.subjects, dictionary(), ['S1','S2','S3'])
        self.assertEqual(coverage[0]['donorCount'], 2)
        self.assertEqual(coverage[0]['sampleCount'], 3)
        self.assertEqual(donor_medians([0, 0, 10], groups), [5])
        self.assertEqual(donor_medians([0, 0, 0], groups), [0])
        self.assertEqual(counts['excludedSamples'], 1)
        self.assertEqual(counts['wgsSamples'], 1)

    def test_rejects_missing_extra_duplicate_and_excluded_matrix_samples(self):
        for columns in [['S1','S2'], ['S1','S2','S3','S4'], ['S1','S1','S3'], ['S1','S2','UNKNOWN']]:
            with self.assertRaises(ValueError):
                public_manifest(self.samples, self.subjects, dictionary(), columns)

    def test_never_guesses_age_cohorts_or_anatomy(self):
        for field, value in [('AGECOHORT','neonatal'), ('AGECOHORT','')]:
            subjects = [dict(self.subjects[0], **{field:value}), self.subjects[1]]
            with self.assertRaises(ValueError):
                public_manifest(self.samples, subjects, dictionary(), ['S1','S2','S3'])
        altered = dictionary(); altered[0]['v1'] = '1=Neonatal'
        with self.assertRaises(ValueError):
            public_manifest(self.samples, self.subjects, altered, ['S1','S2','S3'])

    def test_installs_complete_snapshot_and_preserves_it_on_truncated_matrix(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            paths = write_inputs(root)
            matrix = MATRIX
            target = root/'context.sqlite'
            manifest = build_snapshot(paths, target)
            self.assertEqual(manifest['geneCount'], 1)
            with sqlite3.connect(target) as db:
                self.assertEqual(json.loads(db.execute('SELECT medians FROM genes').fetchone()[0]), [5])
            db.close()
            original = target.read_bytes()
            with gzip.open(paths['tpm'], 'wt') as out: out.write(matrix.replace('1\t3', '2\t3'))
            with self.assertRaises(ValueError): build_snapshot(paths, target)
            self.assertEqual(target.read_bytes(), original)
            self.assertEqual(list(root.glob('*.tmp')), [])

class AbandonedTemporaryTests(unittest.TestCase):
    """A killed import leaves `<snapshot>.<pid>.tmp`; the next run removes it, but never a live one."""

    def run_import(self, root, leftovers):
        paths = write_inputs(root)
        for name in leftovers:
            (root/name).write_text('half a database')
        build_snapshot(paths, root/'context.sqlite')
        return sorted(p.name for p in root.iterdir() if p.name.endswith(('.tmp', '.tmp-journal')))

    def test_removes_only_the_temporaries_of_dead_processes(self):
        dead = subprocess.Popen([sys.executable, '-c', ''])
        dead.wait()
        live = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
        try:
            with tempfile.TemporaryDirectory() as directory:
                kept = [f'context.sqlite.{live.pid}.tmp', f'other.sqlite.{dead.pid}.tmp']
                left = self.run_import(Path(directory), kept + [f'context.sqlite.{dead.pid}.tmp', f'context.sqlite.{dead.pid}.tmp-journal'])
                self.assertEqual(left, sorted(kept))
            self.assertIsNone(live.poll(), 'checking whether a process is alive must not stop it')
        finally:
            live.kill()
            live.wait()

    def test_refuses_to_overwrite_a_temporary_carrying_its_own_pid(self):
        with tempfile.TemporaryDirectory() as directory:
            own = Path(directory)/f'context.sqlite.{os.getpid()}.tmp'
            with self.assertRaises(ValueError):
                self.run_import(Path(directory), [own.name])
            self.assertEqual(own.read_text(), 'half a database')

if __name__ == '__main__': unittest.main()
