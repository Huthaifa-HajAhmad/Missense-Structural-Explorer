# /// script
# dependencies = [
#   "fastapi",
#   "uvicorn",
#   "pydantic",
#   "torch",
#   "numpy",
#   "scipy",
#   "pandas",
#   "biopython",
#   "biotite",
#   "pdb2pqr",
#   "httpx"
# ]
# ///

import os
import sys
# Add paths for imports
sys.path.append(os.path.abspath(os.path.dirname(__file__)))
sys.path.append(os.path.abspath(os.path.dirname(os.path.dirname(__file__))))

import tempfile
import types
import unittest
from unittest.mock import MagicMock, Mock, mock_open, patch
from fastapi import HTTPException
import torch
import numpy as np
from model_server import clear_model_cache

class TestModelServerHealth(unittest.TestCase):
    def test_warming_includes_each_model_without_overwriting_ready_models(self):
        from unittest.mock import patch
        from model_server import health_check, models
        for name in ('thermompnn', 'stabilityoracle'):
            for state in ('downloading', 'loading'):
                statuses = {key: 'ready' for key in models.model_status}
                statuses[name] = state
                with self.subTest(name=name, state=state), patch.dict(models.model_status, statuses, clear=True):
                    health = health_check()
                    self.assertEqual(health['state'], 'warming_up')
                    self.assertEqual(health['model_status'], statuses)

    def test_finished_and_failed_models_are_not_reported_as_loading(self):
        from unittest.mock import patch
        from model_server import health_check, models
        with patch.dict(models.model_status, {'thermompnn': 'failed', 'stabilityoracle': 'ready'}, clear=True):
            health = health_check()
            self.assertEqual(health['state'], 'ready')
            self.assertEqual(health['model_status']['thermompnn'], 'failed')
            # Deployment readiness waits on this flag: one model that passed its check is enough.
            self.assertTrue(health['model_loaded'])

    def test_no_ready_model_is_not_loaded(self):
        from unittest.mock import patch
        from model_server import health_check, models
        with patch.dict(models.model_status, {'thermompnn': 'failed', 'stabilityoracle': 'failed'}, clear=True):
            self.assertFalse(health_check()['model_loaded'])

    def test_retired_language_model_routes_are_not_served(self):
        from model_server import app
        paths = {getattr(route, 'path', '') for route in app.routes}
        for retired in ('/predict/vesm', '/predict/esm2', '/predict/esm3', '/predict/saprot', '/predict/esmfold'):
            self.assertNotIn(retired, paths)


class TestModelServerHelpers(unittest.TestCase):

    def test_resolve_default_num_threads(self):
        import model_server
        from tools.model_server_app import models as app_models

        for fn in (model_server.resolve_default_num_threads, app_models.resolve_default_num_threads):
            # <=2-vCPU hosts default to 1 thread to prevent oversubscription alongside FoldX + P2Rank
            self.assertEqual(fn(env={}, cpu_count=1), "1")
            self.assertEqual(fn(env={}, cpu_count=2), "1")
            # >=4-vCPU hosts keep 2 threads by default
            self.assertEqual(fn(env={}, cpu_count=3), "2")
            self.assertEqual(fn(env={}, cpu_count=4), "2")
            self.assertEqual(fn(env={}, cpu_count=20), "2")
            # Explicit env overrides take precedence (TORCH_NUM_THREADS over OMP_NUM_THREADS)
            self.assertEqual(fn(env={"OMP_NUM_THREADS": "3"}, cpu_count=2), "3")
            self.assertEqual(fn(env={"TORCH_NUM_THREADS": "4"}, cpu_count=2), "4")
            self.assertEqual(fn(env={"TORCH_NUM_THREADS": "4", "OMP_NUM_THREADS": "1"}, cpu_count=2), "4")
            # Whitespace-only overrides fall through cleanly
            self.assertEqual(fn(env={"TORCH_NUM_THREADS": "  ", "OMP_NUM_THREADS": "3"}, cpu_count=2), "3")
            self.assertEqual(fn(env={"TORCH_NUM_THREADS": " ", "OMP_NUM_THREADS": ""}, cpu_count=2), "1")

    def test_validate_missense_residues(self):
        from model_server import validate_missense_residues, HTTPException
        
        # Canonical amino acids should pass (return None or raise no error)
        validate_missense_residues("A", "C")
        validate_missense_residues("a", "c")
        
        # Non-canonical/non-missense amino acids should raise HTTPException
        with self.assertRaises(HTTPException) as ctx:
            validate_missense_residues("fs", "A")
        self.assertEqual(ctx.exception.status_code, 400)
        
        with self.assertRaises(HTTPException) as ctx:
            validate_missense_residues("A", "Ter")
        self.assertEqual(ctx.exception.status_code, 400)
        
        with self.assertRaises(HTTPException) as ctx:
            validate_missense_residues("del", "ins")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_clear_model_cache_endpoint(self):
        res = clear_model_cache()
        self.assertEqual(res.get("status"), "success")

    def test_thermompnn_prediction(self):
        from tools.model_server_app.routers.thermompnn import predict_thermompnn_sync, ThermoMpnnRequest, HTTPException
        
        # 1. Invalid mutation format must raise 400
        req_bad = ThermoMpnnRequest(pdb_content="ATOM  1  CA  ARG A 1  0 0 0", mutation="invalid_mut")
        with self.assertRaises(HTTPException) as ctx:
            predict_thermompnn_sync(req_bad)
        self.assertEqual(ctx.exception.status_code, 400)

        # 2. Missing PDB must raise 400
        req_empty = ThermoMpnnRequest(pdb_content="", mutation="RA408W")
        with self.assertRaises(HTTPException) as ctx:
            predict_thermompnn_sync(req_empty)
        self.assertEqual(ctx.exception.status_code, 400)

        # 3. Wild-type residue mismatch must raise 422 instead of silently substituting parsed_wt
        sample_pdb = (
            "ATOM      1  N   ARG A 408      11.104  13.205  -9.943  1.00 80.00           N\n"
            "ATOM      2  CA  ARG A 408      11.500  14.500 -10.500  1.00 80.00           C\n"
            "ATOM      3  C   ARG A 408      12.000  14.000 -11.000  1.00 80.00           C\n"
            "ATOM      4  O   ARG A 408      12.500  13.000 -11.500  1.00 80.00           O\n"
        )
        req_mismatch = ThermoMpnnRequest(pdb_content=sample_pdb, mutation="LA408W")
        with self.assertRaises(HTTPException) as ctx_mismatch:
            predict_thermompnn_sync(req_mismatch)
        self.assertEqual(ctx_mismatch.exception.status_code, 422)

        # 4. Missing position on offset crystal structure (min_resn > 0) must raise 422, not fall back to pos - 1
        offset_pdb = (
            "ATOM      1  N   ALA A  50      10.000  10.000  10.000  1.00 20.00           N\n"
            "ATOM      2  CA  ALA A  50      11.000  10.000  10.000  1.00 20.00           C\n"
            "ATOM      3  C   ALA A  50      12.000  10.000  10.000  1.00 20.00           C\n"
            "ATOM      4  O   ALA A  50      13.000  10.000  10.000  1.00 20.00           O\n"
            "ATOM      5  N   GLY A  55      20.000  10.000  10.000  1.00 20.00           N\n"
            "ATOM      6  CA  GLY A  55      21.000  10.000  10.000  1.00 20.00           C\n"
            "ATOM      7  C   GLY A  55      22.000  10.000  10.000  1.00 20.00           C\n"
            "ATOM      8  O   GLY A  55      23.000  10.000  10.000  1.00 20.00           O\n"
        )
        req_missing = ThermoMpnnRequest(pdb_content=offset_pdb, mutation="AA2V")
        with self.assertRaises(HTTPException) as ctx_missing:
            predict_thermompnn_sync(req_missing)
        self.assertEqual(ctx_missing.exception.status_code, 422)

        # 5. Valid PDB structure - either returns official model prediction or explicit 503 (never fake numbers)
        req = ThermoMpnnRequest(pdb_content=sample_pdb, mutation="RA408W")
        try:
            result = predict_thermompnn_sync(req)
            self.assertEqual(result.get("status"), "success")
            self.assertIn("ddG", result)
            self.assertIsInstance(result["ddG"], float)
            self.assertIn("ThermoMPNN", result.get("provenance", ""))
        except HTTPException as e:
            # Explicit 503 is expected if offline without pre-trained weights
            self.assertEqual(e.status_code, 503)

    def test_stabilityoracle_featurization(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        def atom(serial, name, res_name, chain, res_seq, x, bfactor="95.00"):
            element = name[0]
            return f"ATOM  {serial:5d}  {name:<3} {res_name} {chain}{res_seq:4d}    {x:8.3f}{0:8.3f}{0:8.3f}  1.00 {bfactor}           {element}"

        def pdb(bfactor):
            return "\n".join([
                "HETATM    1  O   HOH A  10       0.000   0.000   0.000  1.00 99.00           O",
                atom(2, "CA", "GLY", "A", 10, 50.0, bfactor),
                atom(3, "CA", "ARG", "B", 10, 1.0, bfactor),
                atom(4, "CB", "ARG", "B", 10, 2.0, bfactor),
                atom(5, "CA", "LEU", "B", 11, 3.5, bfactor),
                atom(6, "CB", "LEU", "B", 11, 4.0, bfactor),
                atom(7, "CA", "SER", "B", 40, 30.0, bfactor),
                "ENDMDL",
                atom(8, "CA", "ARG", "B", 10, 9.0, bfactor),
            ])

        seen = {}

        def fake_prepare(chain_text):
            seen["text"] = chain_text
            names = ["CA", "CB", "CA", "HA", "CB", "CA"]
            return {
                "xyz": np.array([[1.0, 0, 0], [2.0, 0, 0], [3.5, 0, 0], [3.6, 0, 0], [4.0, 0, 0], [30.0, 0, 0]]),
                "names": names,
                "res_seqs": np.array([10, 10, 11, 11, 11, 40]),
                "chains": np.array(["B"] * 6),
                "elements": ["C", "C", "C", "H", "C", "C"],
                "charge": np.array([0.25, 0.1, 0.25, 0.09, 0.07, 0.25]),
                "exposure": np.array([5.0, 6.0, 7.0, 0.0, 8.0, 9.0]),
            }

        SO._prepared_chains.clear()
        with patch.object(SO, "_prepare_chain", fake_prepare):
            coords, types, pp, ca, mask, aa, contacts = SO.featurize_pdb_for_stability_oracle(pdb("95.00"), position=10, wt="R", mut="H", chain="B")
            _, _, pp_low, _, _, _, _ = SO.featurize_pdb_for_stability_oracle(pdb("10.00"), position=10, wt="R", mut="H", chain="B")

        # First model, without water, a far-away chain or a second copy from a later model.
        self.assertNotIn("HOH", seen["text"])
        self.assertNotIn(" A  10", seen["text"])
        self.assertNotIn("   9.000", seen["text"])
        self.assertTrue(torch.allclose(ca, torch.tensor([[1.0, 0.0, 0.0]])))
        # Only residue 11's atoms: the variant residue is removed and residue 40 is beyond 10 A.
        self.assertEqual(int(mask.sum().item()), 3)
        self.assertEqual(contacts, 2)
        self.assertTrue(torch.allclose(coords[0, 0], torch.tensor([3.5, 0.0, 0.0])))
        self.assertEqual(types[0, 1].item(), 0)  # the hydrogen
        self.assertAlmostEqual(pp[0, 1, 0].item(), 0.09, places=5)
        self.assertEqual(pp[0, 1, 1].item(), 0.0)  # hydrogens carry no exposure
        # The B-factor column holds pLDDT on AlphaFold models and must not reach the inputs.
        self.assertTrue(torch.allclose(pp, pp_low))

        # Wild-type mismatch on the selected chain is refused before any work is done.
        with self.assertRaisesRegex(ValueError, "Wild-type residue mismatch"):
            SO.featurize_pdb_for_stability_oracle(pdb("95.00"), position=10, wt="R", mut="H", chain="A")

    def test_stabilityoracle_environment_includes_a_partner_chain_touching_the_site(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        def atom(serial, name, res_name, chain, res_seq, x):
            return f"ATOM  {serial:5d}  {name:<3} {res_name} {chain}{res_seq:4d}    {x:8.3f}{0:8.3f}{0:8.3f}  1.00 95.00           {name[0]}"

        pdb = "\n".join([
            atom(1, "CA", "ARG", "B", 10, 1.0),
            atom(2, "CA", "LEU", "A", 10, 4.0),  # Touches the site and has the same number as the variant residue.
            atom(3, "CA", "SER", "C", 10, 40.0),  # Far from the site.
        ])
        seen = {}

        def fake_prepare(text):
            seen["text"] = text
            return {
                "xyz": np.array([[1.0, 0, 0], [4.0, 0, 0]]), "names": ["CA", "CA"], "res_seqs": np.array([10, 10]),
                "chains": np.array(["B", "A"]), "elements": ["C", "C"], "charge": np.array([0.2, 0.3]), "exposure": np.array([1.0, 2.0]),
            }

        SO._prepared_chains.clear()
        with patch.object(SO, "_prepare_chain", fake_prepare):
            coords, _, _, ca, mask, _, contacts = SO.featurize_pdb_for_stability_oracle(pdb, position=10, wt="R", mut="H", chain="B")
        self.assertIn("LEU A", seen["text"])
        self.assertNotIn("SER C", seen["text"])
        self.assertTrue(torch.allclose(ca, torch.tensor([[1.0, 0.0, 0.0]])))
        # Only the variant residue is removed, not the partner's residue with the same number.
        self.assertEqual(contacts, 1)
        self.assertTrue(torch.allclose(coords[0, 0], torch.tensor([4.0, 0.0, 0.0])))

    def test_stabilityoracle_says_why_when_hydrogens_cannot_be_added(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        pdb = "ATOM      1  CA  ARG B  10       1.000   0.000   0.000  1.00 95.00           C\n"
        run = Mock(return_value=types.SimpleNamespace(returncode=1))
        SO._prepared_chains.clear()
        with patch.object(SO.subprocess, "run", run):
            for _ in range(2):
                with self.assertRaisesRegex(ValueError, "PDB2PQR could not add hydrogens"):
                    SO.featurize_pdb_for_stability_oracle(pdb, position=10, wt="R", mut="H", chain="B")
        # The same chain fails the same way, so the second variant does not pay for another attempt.
        self.assertEqual(run.call_count, 1)

    def test_stabilityoracle_out_of_time_is_a_busy_answer_and_is_not_kept(self):
        from tools.model_server_app.engine_resilience import GateDeadlineExceeded
        from tools.model_server_app.routers import stabilityoracle as SO

        pdb = "ATOM      1  CA  ARG B  10       1.000   0.000   0.000  1.00 95.00           C\n"
        request = SO.StabilityOracleRequest(sequence="", position=10, wt="R", mut="H", wtPdb=pdb, chain="B")
        run = Mock(side_effect=SO.subprocess.TimeoutExpired("pdb2pqr", 1))
        SO._prepared_chains.clear()
        with patch.object(SO, "get_stability_oracle_model"), patch.object(SO.subprocess, "run", run):
            for _ in range(2):
                with self.assertRaises(GateDeadlineExceeded):
                    SO.predict_stabilityoracle_sync(request)
        self.assertEqual(run.call_count, 2)

    def test_stabilityoracle_passes_wait_at_the_shared_cpu_gate(self):
        from tools.model_server_app import models
        from tools.model_server_app.engine_resilience import GateDeadlineExceeded, request_deadline
        from tools.model_server_app.routers import stabilityoracle as SO

        pdb = "ATOM      1  CA  ARG B  10       1.000   0.000   0.000  1.00 95.00           C\n"
        request = SO.StabilityOracleRequest(sequence="", position=10, wt="R", mut="H", wtPdb=pdb, chain="B")
        run = Mock()
        token = request_deadline.set(0.0)  # The caller has already gone.
        SO._prepared_chains.clear()
        with patch.object(SO, "get_stability_oracle_model"), patch.object(SO.subprocess, "run", run):
            with self.assertRaises(GateDeadlineExceeded):
                SO.predict_stabilityoracle_sync(request)
        request_deadline.reset(token)
        run.assert_not_called()

    def test_stabilityoracle_refuses_missing_or_damaged_tables_and_only_it_stops(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        request = SO.StabilityOracleRequest(sequence="", position=10, wt="R", mut="H", wtPdb="END\n", chain="B")
        for opened in (Mock(side_effect=FileNotFoundError("stability_oracle_inputs.json")), mock_open(read_data='{"heavyCharge": {}}')):
            SO._input_tables.cache_clear()
            with patch.object(SO, "get_stability_oracle_model"), patch("builtins.open", opened):
                with self.assertRaises(HTTPException) as caught:
                    SO.predict_stabilityoracle_sync(request)
            self.assertEqual(caught.exception.status_code, 503)
        SO._input_tables.cache_clear()
        self.assertTrue(SO._input_tables()["heavyCharge"])

    def test_stabilityoracle_says_when_pdb2pqr_is_not_installed(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        request = SO.StabilityOracleRequest(sequence="", position=10, wt="R", mut="H", wtPdb="END\n", chain="B")
        with patch.object(SO, "get_stability_oracle_model"), patch.object(SO.importlib.util, "find_spec", return_value=None):
            with self.assertRaises(HTTPException) as caught:
                SO.predict_stabilityoracle_sync(request)
        self.assertEqual(caught.exception.status_code, 503)
        self.assertIn("PDB2PQR is not installed", caught.exception.detail)


    def test_thermompnn_passes_wait_at_the_shared_cpu_gate(self):
        from tools.model_server_app.engine_resilience import GateDeadlineExceeded, request_deadline
        from tools.model_server_app.routers import thermompnn as T

        atoms = [("N", 11.104, 13.205, -9.943), ("CA", 11.5, 14.5, -10.5), ("C", 12.0, 14.0, -11.0), ("O", 12.5, 13.0, -11.5)]
        pdb = "".join(
            f"ATOM  {number:5d}  {name:<3s} ARG A 408    {x:8.3f}{y:8.3f}{z:8.3f}  1.00 80.00           {name[0]}\n"
            for number, (name, x, y, z) in enumerate(atoms, 1)
        )
        model = Mock()
        token = request_deadline.set(0.0)  # The caller has already gone.
        with patch.object(T, "get_official_model", return_value=model):
            with self.assertRaises(GateDeadlineExceeded):
                T.predict_thermompnn_sync(T.ThermoMpnnRequest(pdb_content=pdb, mutation="RA408W"))
        request_deadline.reset(token)
        model.assert_not_called()

    def test_thermompnn_reads_only_the_first_model(self):
        from tools.model_server_app.routers.thermompnn import parse_pdb_chains_for_thermompnn

        def atom(res_seq):
            return f"ATOM      1  CA  ALA A{res_seq:4d}       1.000   0.000   0.000  1.00 95.00           C\n"

        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "nmr.pdb")
            with open(path, "w") as fh:
                fh.write("MODEL 1\n" + atom(1) + "ENDMDL\nMODEL 2\n" + atom(1) + atom(9) + "ENDMDL\n")
            chains, _ = parse_pdb_chains_for_thermompnn(path, atoms=["CA"])
        self.assertEqual(chains["A"]["max_resn"], 0)  # Zero-based. Residue 9 exists only in the second model.


    def test_sidecar_secret_authentication(self):
        import asyncio
        from starlette.requests import Request
        from starlette.responses import Response
        from model_server import verify_secret_header

        async def dummy_call_next(req):
            return Response(content=b"ok", status_code=200)

        # 1. /health is always allowed without secret
        scope_health = {
            "type": "http",
            "method": "GET",
            "path": "/health",
            "headers": []
        }
        res_health = asyncio.run(verify_secret_header(Request(scope_health), dummy_call_next))
        self.assertEqual(res_health.status_code, 200)

        # 2. When SIDECAR_SECRET is configured:
        test_secret = "super_secure_test_secret_32bytes!!"
        old_secret = os.environ.get("SIDECAR_SECRET")
        try:
            os.environ["SIDECAR_SECRET"] = test_secret

            # 2a. Missing header -> 401
            scope_no_header = {
                "type": "http",
                "method": "POST",
                "path": "/models/clear-cache",
                "headers": []
            }
            res_no_header = asyncio.run(verify_secret_header(Request(scope_no_header), dummy_call_next))
            self.assertEqual(res_no_header.status_code, 401)

            # 2b. Wrong secret -> 401
            scope_wrong = {
                "type": "http",
                "method": "POST",
                "path": "/models/clear-cache",
                "headers": [(b"x-sidecar-secret", b"wrong_secret")]
            }
            res_wrong = asyncio.run(verify_secret_header(Request(scope_wrong), dummy_call_next))
            self.assertEqual(res_wrong.status_code, 401)

            # 2c. Correct secret -> 200
            scope_ok = {
                "type": "http",
                "method": "POST",
                "path": "/models/clear-cache",
                "headers": [(b"x-sidecar-secret", test_secret.encode("utf-8"))]
            }
            res_ok = asyncio.run(verify_secret_header(Request(scope_ok), dummy_call_next))
            self.assertEqual(res_ok.status_code, 200)

            # 2d. When SIDECAR_SECRET is not configured on sidecar -> 401
            os.environ.pop("SIDECAR_SECRET", None)
            res_no_env = asyncio.run(verify_secret_header(Request(scope_ok), dummy_call_next))
            self.assertEqual(res_no_env.status_code, 401)
        finally:
            if old_secret is not None:
                os.environ["SIDECAR_SECRET"] = old_secret
            else:
                os.environ.pop("SIDECAR_SECRET", None)


class TestRefusedPassAnswersBusy(unittest.TestCase):
    """
    A pass the CPU gate turned away must reach the caller as `503 busy`.

    It used to be an unhandled exception: FastAPI answered a bare `500`, and the Node clients map an
    unrecognised status to "offline" — so a model server that had just replied was reported to the
    reader as absent, and a retryable busy state was presented as a broken installation.
    """

    def test_a_refused_pass_answers_503_with_a_readable_body(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from tools.model_server_app.engine_resilience import GateDeadlineExceeded, register_refusal_handler

        app = FastAPI()
        register_refusal_handler(app)

        @app.post("/pass")
        def _pass():
            raise GateDeadlineExceeded("The caller's deadline passed while this pass was queued.")

        response = TestClient(app, raise_server_exceptions=False).post("/pass")

        self.assertEqual(response.status_code, 503)
        body = response.json()
        self.assertEqual(body["status"], "busy")
        self.assertTrue(body["retryable"])
        self.assertIn("queued", body["message"])


    def test_thermompnn_disambiguates_heteromer_chains_by_wildtype_residue(self):
        from tools.model_server_app.routers.thermompnn import (
            parse_mutation_code,
            select_thermompnn_target_chain,
            parse_pdb_chains_for_thermompnn,
            predict_thermompnn_sync,
            ThermoMpnnRequest,
        )

        # Unchained standard notation must leave chain=None so heteromer disambiguation runs.
        wt, chain, pos, mut = parse_mutation_code("R3W")
        self.assertEqual((wt, chain, pos, mut), ("R", None, 3, "W"))

        chains = {
            "A": {"seq": ["MAAAA"], "resn_index": {"3": 2}},
            "B": {"seq": ["MKRST"], "resn_index": {"3": 2}},
        }
        chosen = select_thermompnn_target_chain(chains, ["A", "B"], chain, pos, wt=wt)
        self.assertEqual(chosen, "B")

        # Missing CA atom must return 422 rather than sending NaN coordinates to the model.
        pdb_missing_ca = (
            "ATOM      1  N   ALA A   1      10.000  10.000  10.000  1.00 50.00           N\n"
            "ATOM      2  C   ALA A   1      11.000  10.000  10.000  1.00 50.00           C\n"
            "ATOM      3  O   ALA A   1      12.000  10.000  10.000  1.00 50.00           O\n"
            "END\n"
        )
        req = ThermoMpnnRequest(pdb=pdb_missing_ca, mutation="A1G")
        with patch("model_server_app.routers.thermompnn.get_official_model", return_value=Mock()):
            with self.assertRaises(HTTPException) as ctx:
                predict_thermompnn_sync(req)
        self.assertEqual(ctx.exception.status_code, 422)
        self.assertIn("CA", ctx.exception.detail)


class TestGoldenNodeSidecarContract(unittest.TestCase):
    """Cross-language golden fixture check bridging Node callers and FastAPI Pydantic models."""

    def test_golden_contract_fixtures_and_secret_auth_gate(self):
        import json
        from fastapi.testclient import TestClient
        from model_server import HealthResponse, app
        from tools.model_server_app.routers.thermompnn import ThermoMpnnRequest, ThermoMpnnResponse
        from tools.model_server_app.routers.stabilityoracle import StabilityOracleRequest, StabilityOracleResponse

        fixture_path = os.path.join(
            os.path.dirname(os.path.dirname(__file__)),
            "server",
            "services",
            "stability",
            "__tests__",
            "fixtures",
            "sidecar-contracts.json",
        )
        with open(fixture_path, "r", encoding="utf-8") as fh:
            golden = json.load(fh)

        # 1. Validate Pydantic request/response schemas against shared Node golden JSON
        self.assertEqual(HealthResponse(**golden["healthWarmingUp"]).state, "warming_up")
        self.assertEqual(HealthResponse(**golden["healthReady"]).state, "ready")
        self.assertEqual(ThermoMpnnRequest(**golden["thermompnn"]["request"]).mutation, "RA408W")
        self.assertAlmostEqual(ThermoMpnnResponse(**golden["thermompnn"]["successResponse"]).ddG, 1.845)
        self.assertEqual(StabilityOracleRequest(**golden["stabilityoracle"]["request"]).position, 408)
        self.assertAlmostEqual(StabilityOracleResponse(**golden["stabilityoracle"]["successResponse"]).ddG, 2.14)

        # 2. Verify /health bypasses X-Sidecar-Secret while /predict/* enforces 401 when missing/wrong
        with patch.dict(os.environ, {"SIDECAR_SECRET": "contract-test-shared-secret"}):
            client = TestClient(app, raise_server_exceptions=False)
            health_res = client.get("/health")
            self.assertEqual(health_res.status_code, 200)
            HealthResponse(**health_res.json())

            for endpoint, body in (
                ("/predict/thermompnn", golden["thermompnn"]["request"]),
                ("/predict/stabilityoracle", golden["stabilityoracle"]["request"]),
            ):
                missing_auth = client.post(endpoint, json=body)
                self.assertEqual(missing_auth.status_code, 401)
                wrong_auth = client.post(endpoint, json=body, headers={"X-Sidecar-Secret": "wrong-secret"})
                self.assertEqual(wrong_auth.status_code, 401)

            # 3. Positive acceptance check: matching X-Sidecar-Secret passes the middleware and returns 200
            with patch(
                "tools.model_server_app.routers.thermompnn.predict_thermompnn_sync",
                return_value=golden["thermompnn"]["successResponse"],
            ):
                accepted = client.post(
                    "/predict/thermompnn",
                    json=golden["thermompnn"]["request"],
                    headers={"X-Sidecar-Secret": "contract-test-shared-secret", "X-Budget-Ms": "120000"},
                )
                self.assertEqual(accepted.status_code, 200)
                self.assertAlmostEqual(accepted.json()["ddG"], 1.845)


class TestStabilityOracleFastPathAndLocalSasa(unittest.TestCase):
    @staticmethod
    def _pdb_atom(serial, name, res_name, chain, res_seq, x, y=0.0, z=0.0, alt=" ", icode=" ", element=None, record="ATOM  "):
        elem = (element if element is not None else name.lstrip("0123456789")[0]).rjust(2)
        return (
            f"{record}{serial:5d}  {name:<3s}{alt}{res_name:>3s} {chain}{res_seq:4d}{icode}   "
            f"{x:8.3f}{y:8.3f}{z:8.3f}  1.00 95.00          {elem}"
        )

    def test_ieee754_ten_angstrom_norm_boundary_matches_np_linalg_norm(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        diff = np.array([3.649, 4.891, 8.133], dtype=np.float64) - np.array([0.049, 0.091, 0.133], dtype=np.float64)
        self.assertLess(float(np.einsum("i,i->", diff, diff)), 100.0)
        self.assertEqual(float(np.linalg.norm(diff)), 10.0)

        self.assertFalse(SO._prepared_chains._copy_result)
        self.assertFalse(SO._parsed_atoms_cache._copy_result)

        def make_pdb(partner_x):
            return "\n".join([
                self._pdb_atom(1, "CA", "ARG", "B", 10, 0.049, 0.091, 0.133),
                self._pdb_atom(2, "CA", "LEU", "A", 10, partner_x, 4.891, 8.133),
            ])

        def make_fake_prepare(seen):
            def _fake(text):
                seen["text"] = text
                return {
                    "xyz": np.array([[0.049, 0.091, 0.133], [3.648, 4.891, 8.133]]),
                    "names": ["CA", "CA"],
                    "res_seqs": np.array([10, 10]),
                    "chains": np.array(["B", "A"]),
                    "elements": ["C", "C"],
                    "charge": np.array([0.24, 0.24]),
                    "exposure": np.array([1.0, 2.0]),
                }
            return _fake

        SO._prepared_chains.clear()
        SO._parsed_atoms_cache.clear()
        seen_at_10 = {}
        with patch.object(SO, "_prepare_chain", make_fake_prepare(seen_at_10)):
            SO.featurize_pdb_for_stability_oracle(make_pdb(3.649), position=10, wt="R", mut="H", chain="B")
        self.assertNotIn("LEU A", seen_at_10["text"])

        SO._prepared_chains.clear()
        SO._parsed_atoms_cache.clear()
        seen_inside = {}
        with patch.object(SO, "_prepare_chain", make_fake_prepare(seen_inside)):
            SO.featurize_pdb_for_stability_oracle(make_pdb(3.648), position=10, wt="R", mut="H", chain="B")
        self.assertIn("LEU A", seen_inside["text"])

    def test_partner_chain_boundary_band_rechecks_exact_1d_norm(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        alpha_coords = (0.0, 0.037, 0.049)
        boundary_coords = (0.768, 8.677, 5.025)
        boundary_diff = np.array(boundary_coords, dtype=np.float64) - np.array(alpha_coords, dtype=np.float64)
        real_norm = np.linalg.norm
        expected_boundary_1d = bool(real_norm(boundary_diff) < SO.ENVIRONMENT_RADIUS_A)
        self.assertLessEqual(abs(float(real_norm(boundary_diff)) - SO.ENVIRONMENT_RADIUS_A), 1e-11)

        pdb_boundary = "\n".join([
            self._pdb_atom(1, "CA", "ARG", "B", 10, *alpha_coords),
            self._pdb_atom(2, "CA", "LEU", "A", 10, *boundary_coords),
            self._pdb_atom(3, "CA", "GLY", "A", 11, 25.0, 0.037, 0.049),
        ])

        def make_fake_prepare(seen, ca_xyz):
            def _fake(text):
                seen["text"] = text
                return {
                    "xyz": np.array([ca_xyz, [ca_xyz[0] + 2.0, ca_xyz[1], ca_xyz[2]]]),
                    "names": ["CA", "CB"],
                    "res_seqs": np.array([10, 11]),
                    "chains": np.array(["B", "B"]),
                    "elements": ["C", "C"],
                    "charge": np.array([0.24, -0.02]),
                    "exposure": np.array([1.0, 2.0]),
                }
            return _fake

        # 1. Real unmocked norm agrees with exact 1D np.linalg.norm(row) < ENVIRONMENT_RADIUS_A.
        SO._prepared_chains.clear()
        SO._parsed_atoms_cache.clear()
        seen_real = {}
        with patch.object(SO, "_prepare_chain", make_fake_prepare(seen_real, alpha_coords)):
            SO.featurize_pdb_for_stability_oracle(pdb_boundary, position=10, wt="R", mut="H", chain="B")
        self.assertEqual("LEU A" in seen_real["text"], expected_boundary_1d)

        # 2. Simulated 1-ULP 2D BLAS/SIMD drift in the opposite direction of 1D norm must be overridden
        #    by re-checking only the boundary row with exact 1D np.linalg.norm(row).
        perturbed_2d_dist = (
            SO.ENVIRONMENT_RADIUS_A
            if expected_boundary_1d
            else float(np.nextafter(SO.ENVIRONMENT_RADIUS_A, 0.0))
        )
        seen_perturbed = {}
        norm_1d_rows = []

        def adversarial_norm(x, *args, **kwargs):
            axis = kwargs.get("axis")
            if axis is None and not seen_perturbed:
                norm_1d_rows.append(np.asarray(x, dtype=np.float64).copy())
                return real_norm(x, *args, **kwargs)
            if axis == 1 and not seen_perturbed:
                out = real_norm(x, *args, **kwargs)
                return np.where(np.abs(out - SO.ENVIRONMENT_RADIUS_A) <= 1e-11, perturbed_2d_dist, out)
            return real_norm(x, *args, **kwargs)

        SO._prepared_chains.clear()
        SO._parsed_atoms_cache.clear()
        with (
            patch.object(SO, "_prepare_chain", make_fake_prepare(seen_perturbed, alpha_coords)),
            patch.object(SO.np.linalg, "norm", side_effect=adversarial_norm),
        ):
            SO.featurize_pdb_for_stability_oracle(pdb_boundary, position=10, wt="R", mut="H", chain="B")
        self.assertEqual("LEU A" in seen_perturbed["text"], expected_boundary_1d)
        self.assertEqual(len(norm_1d_rows), 1)
        np.testing.assert_array_equal(norm_1d_rows[0], boundary_diff)

        # 3. Opposite drift direction: 1D norm is exactly 10.0 (excluded), 2D drifts 1 ULP below 10.0.
        exact_10_alpha = (0.049, 0.091, 0.133)
        exact_10_partner = (3.649, 4.891, 8.133)
        exact_10_diff = np.array(exact_10_partner, dtype=np.float64) - np.array(exact_10_alpha, dtype=np.float64)
        self.assertEqual(float(real_norm(exact_10_diff)), SO.ENVIRONMENT_RADIUS_A)
        pdb_exact_10 = "\n".join([
            self._pdb_atom(1, "CA", "ARG", "B", 10, *exact_10_alpha),
            self._pdb_atom(2, "CA", "LEU", "A", 10, *exact_10_partner),
        ])
        seen_exact_10 = {}
        norm_1d_exact_10 = []

        def drift_below_norm(x, *args, **kwargs):
            axis = kwargs.get("axis")
            if axis is None and not seen_exact_10:
                norm_1d_exact_10.append(np.asarray(x, dtype=np.float64).copy())
                return real_norm(x, *args, **kwargs)
            if axis == 1 and not seen_exact_10:
                return np.full(len(x), float(np.nextafter(SO.ENVIRONMENT_RADIUS_A, 0.0)), dtype=np.float64)
            return real_norm(x, *args, **kwargs)

        SO._prepared_chains.clear()
        SO._parsed_atoms_cache.clear()
        with (
            patch.object(SO, "_prepare_chain", make_fake_prepare(seen_exact_10, exact_10_alpha)),
            patch.object(SO.np.linalg, "norm", side_effect=drift_below_norm),
        ):
            SO.featurize_pdb_for_stability_oracle(pdb_exact_10, position=10, wt="R", mut="H", chain="B")
        self.assertNotIn("LEU A", seen_exact_10["text"])
        self.assertEqual(len(norm_1d_exact_10), 1)

        # 4. Fast-accept (< 10 - 1e-11) and fast-reject (> 10 + 1e-11) skip 1D re-check.
        pdb_fast = "\n".join([
            self._pdb_atom(1, "CA", "ARG", "B", 10, *alpha_coords),
            self._pdb_atom(2, "CA", "LEU", "A", 10, 5.0, 0.037, 0.049),
            self._pdb_atom(3, "CA", "GLY", "A", 11, *boundary_coords),
            self._pdb_atom(4, "CA", "SER", "C", 10, 20.0, 0.037, 0.049),
        ])
        seen_fast = {}
        norm_1d_fast = []

        def spy_fast_norm(x, *args, **kwargs):
            if kwargs.get("axis") is None and not seen_fast:
                norm_1d_fast.append(x)
            return real_norm(x, *args, **kwargs)

        SO._prepared_chains.clear()
        SO._parsed_atoms_cache.clear()
        with (
            patch.object(SO, "_prepare_chain", make_fake_prepare(seen_fast, alpha_coords)),
            patch.object(SO.np.linalg, "norm", side_effect=spy_fast_norm),
        ):
            SO.featurize_pdb_for_stability_oracle(pdb_fast, position=10, wt="R", mut="H", chain="B")
        self.assertIn("LEU A", seen_fast["text"])
        self.assertNotIn("SER C", seen_fast["text"])
        self.assertEqual(norm_1d_fast, [])

    def test_parsed_atoms_cache_parses_once_across_variants_and_clear_model_cache_flushes_it(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        pdb = "\n".join([
            self._pdb_atom(1, "CA", "GLY", "A", 10, 4.0),
            self._pdb_atom(2, "CA", "ARG", "B", 10, 1.0),
            self._pdb_atom(3, "CA", "LEU", "B", 11, 2.5),
            self._pdb_atom(4, "CA", "ALA", "B", 12, 5.0),
            self._pdb_atom(5, "CA", "SER", "C", 10, 50.0),
        ])

        def fake_prepare(_text):
            return {
                "xyz": np.array([[4.0, 0.0, 0.0], [1.0, 0.0, 0.0], [2.5, 0.0, 0.0], [5.0, 0.0, 0.0]]),
                "names": ["CA", "CA", "CA", "CA"],
                "res_seqs": np.array([10, 10, 11, 12]),
                "chains": np.array(["A", "B", "B", "B"]),
                "elements": ["C", "C", "C", "C"],
                "charge": np.array([0.24, 0.24, 0.24, 0.24]),
                "exposure": np.array([1.0, 2.0, 3.0, 4.0]),
            }

        SO._parsed_atoms_cache.clear()
        SO._prepared_chains.clear()
        with (
            patch.object(SO, "_parse_indexed_pdb", wraps=SO._parse_indexed_pdb) as parse_spy,
            patch.object(SO, "_prepare_chain", fake_prepare),
            patch("copy.deepcopy", side_effect=AssertionError("copy.deepcopy must not run")),
        ):
            SO.featurize_pdb_for_stability_oracle(pdb, position=10, wt="R", mut="H", chain="B")
            SO.featurize_pdb_for_stability_oracle(pdb, position=11, wt="L", mut="A", chain="B")
            SO.featurize_pdb_for_stability_oracle(pdb, position=12, wt="A", mut="V", chain="B")
            self.assertEqual(parse_spy.call_count, 1)

            clear_model_cache()
            SO.featurize_pdb_for_stability_oracle(pdb, position=10, wt="R", mut="H", chain="B")
            self.assertEqual(parse_spy.call_count, 2)

    def test_interleaved_chains_touching_negatives_and_altloc_preserve_byte_identical_chain_text(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        touching_line = "ATOM      1  CA AARG B  10    -123.456-987.6541023.456  1.00 95.00           C"
        interleaved_pdb = "\n".join([
            touching_line,
            self._pdb_atom(2, "CA", "ARG", "B", 10, 500.0, 500.0, 500.0, alt="1"),
            self._pdb_atom(3, "CA", "ALA", "B", 10, -122.0, -987.654, 1023.456, icode="A"),
            self._pdb_atom(4, "HA", "ARG", "B", 10, -123.0, -987.654, 1023.456, element="H"),
            self._pdb_atom(5, "CA", "MSE", "A", 10, -120.5, -987.654, 1023.456, record="HETATM"),
            self._pdb_atom(6, "CA", "LEU", "A", 10, -120.0, -987.654, 1023.456),
            self._pdb_atom(7, "CA", "SER", "C", 10, 300.0, 300.0, 300.0),
            self._pdb_atom(8, "CA", "ALA", "B", 11, -121.0, -987.654, 1023.456),
            "ENDMDL",
            self._pdb_atom(9, "CA", "VAL", "B", 12, -121.5, -987.654, 1023.456),
        ])
        expected_text = (
            "\n".join(a["line"] for a in SO._read_chain_atoms(interleaved_pdb, "B") if a["chain"] in {"A", "B"})
            + "\nEND\n"
        )
        seen = {}

        def fake_prepare(text):
            seen["text"] = text
            return {
                "xyz": np.array([[-123.456, -987.654, 1023.456], [-120.0, -987.654, 1023.456], [-121.0, -987.654, 1023.456]]),
                "names": ["CA", "CA", "CA"],
                "res_seqs": np.array([10, 10, 11]),
                "chains": np.array(["B", "A", "B"]),
                "elements": ["C", "C", "C"],
                "charge": np.array([0.24, 0.24, 0.24]),
                "exposure": np.array([1.0, 2.0, 3.0]),
            }

        SO._parsed_atoms_cache.clear()
        SO._prepared_chains.clear()
        with patch.object(SO, "_prepare_chain", fake_prepare):
            SO.featurize_pdb_for_stability_oracle(interleaved_pdb, position=10, wt="R", mut="H", chain="B")
        self.assertEqual(seen["text"], expected_text)

    def test_protor_1_88_angstrom_boundary_at_16_49_matches_full_chain_sasa_bit_identically(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        self.assertEqual(SO._GOLDEN_SPHERE_100.shape, (100, 3))
        self.assertFalse(SO._GOLDEN_SPHERE_100.flags.writeable)

        pdb = "\n".join([
            self._pdb_atom(1, "CA", "GLY", "A", 10, 0.0),
            self._pdb_atom(2, "CB", "ALA", "A", 11, 9.99),
            self._pdb_atom(3, "CD1", "LEU", "A", 12, 16.49),
            self._pdb_atom(4, "CA", "ALA", "A", 99, 50.0),
        ])
        prepared = {
            "xyz": np.array([[0.0, 0.0, 0.0], [9.99, 0.0, 0.0], [16.49, 0.0, 0.0], [50.0, 0.0, 0.0]]),
            "names": ["CA", "CB", "CD1", "CA"],
            "res_seqs": np.array([10, 11, 12, 99]),
            "chains": np.array(["A", "A", "A", "A"]),
            "elements": ["C", "C", "C", "C"],
            "charge": np.array([0.24, -0.02, -0.02, 0.24]),
            "heavy": np.array([0, 1, 2, 3]),
            "radii": np.array([1.88, 1.88, 1.88, 1.88]),
            "exposure": None,
        }
        full_areas = SO._shrake_rupley_areas(prepared["xyz"], prepared["radii"])
        unoccluded = 4.0 * np.pi * (1.88 + SO.PROBE_RADIUS_A) ** 2
        self.assertLess(full_areas[1], unoccluded)
        self.assertGreater(full_areas[1], 133.84)
        self.assertLess(full_areas[1], 133.85)

        tree_sizes = []
        real_tree = SO.cKDTree

        def spy_tree(points, *args, **kwargs):
            tree_sizes.append(len(points))
            return real_tree(points, *args, **kwargs)

        SO._parsed_atoms_cache.clear()
        SO._prepared_chains.clear()
        with patch.object(SO, "_prepare_chain", return_value=prepared), patch.object(SO, "cKDTree", spy_tree):
            _, _, pp, _, mask, _, contacts = SO.featurize_pdb_for_stability_oracle(pdb, position=10, wt="G", mut="A", chain="A")

        self.assertEqual(tree_sizes, [3])
        self.assertEqual(int(mask.sum().item()), 1)
        self.assertEqual(contacts, 1)
        self.assertEqual(pp[0, 0, 1].item(), float(np.float32(full_areas[1])))

    def test_multi_hundred_residue_local_sasa_matches_full_chain_torch_equal_with_smaller_kdtree(self):
        from tools.model_server_app.routers import stabilityoracle as SO

        num_res = 320
        pdb_lines = []
        xyz_rows = []
        names = []
        res_seqs = []
        elements = []
        charges = []
        heavy_radii = []
        heavy_idx = []
        serial = 1

        # 8 packed 40-residue helices: compact core around residue 160 plus far-away helices.
        for r in range(num_res):
            res_seq = r + 1
            helix = r // 40
            local_i = r % 40
            bx = (helix % 4) * 14.0
            by = (helix // 4) * 14.0
            angle = local_i * 1.745
            cx = bx + 2.3 * np.cos(angle)
            cy = by + 2.3 * np.sin(angle)
            cz = local_i * 1.5
            pdb_lines.append(self._pdb_atom(serial, "CA", "LEU", "A", res_seq, cx, cy, cz))
            serial += 1

            for atom_name, dx, dy, dz, elem, rad in (
                ("N", -1.2, 0.0, -0.4, "N", 1.64),
                ("CA", 0.0, 0.0, 0.0, "C", 1.88),
                ("CB", 0.8, 1.1, 0.2, "C", 1.88),
                ("CG", 1.5, 1.8, 0.6, "C", 1.88),
                ("O", 0.5, -1.1, 0.4, "O", 1.42),
            ):
                heavy_idx.append(len(xyz_rows))
                xyz_rows.append([cx + dx, cy + dy, cz + dz])
                names.append(atom_name)
                res_seqs.append(res_seq)
                elements.append(elem)
                charges.append(0.1)
                heavy_radii.append(rad)

            xyz_rows.append([cx + 0.1, cy + 0.1, cz + 0.9])
            names.append("HA")
            res_seqs.append(res_seq)
            elements.append("H")
            charges.append(0.07)

        pdb = "\n".join(pdb_lines)
        xyz = np.array(xyz_rows, dtype=np.float64)
        heavy = np.array(heavy_idx, dtype=np.intp)
        radii = np.array(heavy_radii, dtype=np.float64)
        full_heavy_areas = SO._shrake_rupley_areas(xyz[heavy], radii)
        exposure_full = np.zeros(len(xyz), dtype=np.float64)
        exposure_full[heavy] = full_heavy_areas

        base = {
            "xyz": xyz,
            "names": names,
            "res_seqs": np.array(res_seqs),
            "chains": np.array(["A"] * len(xyz)),
            "elements": elements,
            "charge": np.array(charges),
            "heavy": heavy,
            "radii": radii,
        }
        prepared_full = {**base, "exposure": exposure_full}
        prepared_local = {**base, "exposure": None}

        SO._parsed_atoms_cache.clear()
        SO._prepared_chains.clear()
        with patch.object(SO, "_prepare_chain", return_value=prepared_full):
            _, _, pp_full, _, mask_full, _, _ = SO.featurize_pdb_for_stability_oracle(pdb, position=160, wt="L", mut="A", chain="A")

        tree_sizes = []
        real_tree = SO.cKDTree

        def spy_tree(points, *args, **kwargs):
            tree_sizes.append(len(points))
            return real_tree(points, *args, **kwargs)

        SO._prepared_chains.clear()
        with patch.object(SO, "_prepare_chain", return_value=prepared_local), patch.object(SO, "cKDTree", spy_tree):
            _, _, pp_local, _, mask_local, _, _ = SO.featurize_pdb_for_stability_oracle(pdb, position=160, wt="L", mut="A", chain="A")

        self.assertGreater(int(mask_full.sum().item()), 20)
        self.assertTrue(torch.equal(mask_local, mask_full))
        self.assertTrue(torch.equal(pp_local[:, :, 1], pp_full[:, :, 1]))
        self.assertEqual(len(tree_sizes), 1)
        self.assertLess(tree_sizes[0], len(heavy) // 2)


class TestThermoMpnnPlainListCoordsAndZeroCopy(unittest.TestCase):
    def test_parse_pdb_lines_emits_plain_float_lists_and_bit_identical_coords_chain(self):
        from tools.model_server_app.routers.thermompnn import parse_pdb_lines_for_thermompnn

        pdb = "\n".join([
            "ATOM      1  N   ALA A   1      10.000  11.000  12.000  1.00 80.00           N",
            "ATOM      2  CA  ALA A   1    -123.456-987.654 100.125  1.00 80.00           C",
            "ATOM      3  C   ALA A   1      12.000  11.000  12.000  1.00 80.00           C",
            "ATOM      4  O   ALA A   1      13.000  11.000  12.000  1.00 80.00           O",
            "ATOM      5  N   GLY A   1A     14.000  11.000  12.000  1.00 80.00           N",
            "ATOM      6  CA  GLY A   1A     15.000  11.000  12.000  1.00 80.00           C",
            "ATOM      7  C   GLY A   1A     16.000  11.000  12.000  1.00 80.00           C",
            "ATOM      8  O   GLY A   1A     17.000  11.000  12.000  1.00 80.00           O",
            "HETATM    9  N   MSE A   3      20.000  11.000  12.000  1.00 80.00           N",
            "HETATM   10  CA  MSE A   3      21.000  11.000  12.000  1.00 80.00           C",
            "HETATM   11  C   MSE A   3      22.000  11.000  12.000  1.00 80.00           C",
            "HETATM   12  O   MSE A   3      23.000  11.000  12.000  1.00 80.00           O",
            "ATOM     13  N   SER A   4      24.000  11.000  12.000  1.00 80.00           N",
            "ATOM     14  CA  SER A   4      25.000  11.000  12.000  1.00 80.00           C",
            "ATOM     15  C   SER A   4      26.000  11.000  12.000  1.00 80.00           C",
        ])
        chains, order = parse_pdb_lines_for_thermompnn(pdb.splitlines())
        self.assertEqual(order, ["A"])
        self.assertEqual(chains["A"]["seq"], ["AG-MS"])

        for atom in ("N", "CA", "C", "O"):
            rows = chains["A"]["xyz"][atom]
            self.assertEqual(len(rows), 5)
            for row in rows:
                self.assertIs(type(row), list)
                self.assertEqual(len(row), 3)
                self.assertTrue(all(type(val) is float for val in row))

        self.assertIsNot(chains["A"]["xyz"]["N"][2], chains["A"]["xyz"]["CA"][2])
        self.assertIsNot(chains["A"]["xyz"]["O"][2], chains["A"]["xyz"]["O"][4])

        nan3 = [np.nan, np.nan, np.nan]
        expected = {
            "N": [[10.0, 11.0, 12.0], [14.0, 11.0, 12.0], nan3, [20.0, 11.0, 12.0], [24.0, 11.0, 12.0]],
            "CA": [[-123.456, -987.654, 100.125], [15.0, 11.0, 12.0], nan3, [21.0, 11.0, 12.0], [25.0, 11.0, 12.0]],
            "C": [[12.0, 11.0, 12.0], [16.0, 11.0, 12.0], nan3, [22.0, 11.0, 12.0], [26.0, 11.0, 12.0]],
            "O": [[13.0, 11.0, 12.0], [17.0, 11.0, 12.0], nan3, [23.0, 11.0, 12.0], nan3],
        }
        for atom in ("N", "CA", "C", "O"):
            np.testing.assert_allclose(
                np.asarray(chains["A"]["xyz"][atom], dtype=np.float64),
                np.asarray(expected[atom], dtype=np.float64),
                rtol=0,
                atol=0,
                equal_nan=True,
            )

    def test_warm_thermompnn_caches_skip_deepcopy(self):
        from tools.model_server_app.routers import thermompnn as T

        self.assertFalse(T._parsed_pdb_cache._copy_result)
        self.assertFalse(T._wt_backbone_cache._copy_result)

        pdb = "\n".join([
            "ATOM      1  N   ALA A   1      10.000  11.000  12.000  1.00 80.00           N",
            "ATOM      2  CA  ALA A   1      11.000  11.000  12.000  1.00 80.00           C",
            "ATOM      3  C   ALA A   1      12.000  11.000  12.000  1.00 80.00           C",
            "ATOM      4  O   ALA A   1      13.000  11.000  12.000  1.00 80.00           O",
            "ATOM      5  N   GLY A   2      14.000  11.000  12.000  1.00 80.00           N",
            "ATOM      6  CA  GLY A   2      15.000  11.000  12.000  1.00 80.00           C",
            "ATOM      7  C   GLY A   2      16.000  11.000  12.000  1.00 80.00           C",
            "ATOM      8  O   GLY A   2      17.000  11.000  12.000  1.00 80.00           O",
        ])

        mock_model = MagicMock(spec=T.TransferModel)

        def encode_backbone(parsed_dict):
            self.assertIs(type(parsed_dict["coords_chain_A"]["CA_chain_A"][0]), list)
            return (torch.zeros(1, 2, 256), torch.zeros(1, 2, 128), torch.ones(1, 2))

        mock_model.encode_backbone.side_effect = encode_backbone
        mock_model.score_mutations.return_value = ([{"ddG": torch.tensor([0.75])}], None)

        T._parsed_pdb_cache.clear()
        T._wt_backbone_cache.clear()
        with (
            patch.object(T, "get_official_model", return_value=mock_model),
            patch("copy.deepcopy", side_effect=AssertionError("copy.deepcopy must not run")),
        ):
            r1 = T.predict_thermompnn_sync(T.ThermoMpnnRequest(pdb_content=pdb, mutation="AA1G"))
            r2 = T.predict_thermompnn_sync(T.ThermoMpnnRequest(pdb_content=pdb, mutation="GA2A"))

        self.assertEqual(r1["ddG"], 0.75)
        self.assertEqual(r2["ddG"], 0.75)
        self.assertEqual(mock_model.encode_backbone.call_count, 1)
        self.assertEqual(mock_model.score_mutations.call_count, 2)


if __name__ == "__main__":
    unittest.main()

