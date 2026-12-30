"""Models checked against what their authors publish, not against what we expect.

A silently missing layer kept ThermoMPNN loading, answering and passing every test while it gave near-constant values
(SD 0.19 kcal/mol on S669, r 0.19 against lab measurements). A test that only checks that a model answers cannot see that,
so these compare outputs with the authors' own published numbers or documented method.
"""
import csv
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

try:
    import torch
except ImportError:
    torch = None

ROOT = os.path.abspath(os.path.dirname(__file__))
# Set in CI. There a missing checkpoint must fail, because a skipped check cannot catch a silently broken model.
REQUIRE_WEIGHTS = os.environ.get("REQUIRE_MODEL_WEIGHTS") == "1"
EXAMPLES = os.path.join(ROOT, "thermompnn", "examples")
WEIGHTS = os.path.join(ROOT, "thermompnn", "models", "thermoMPNN_default.pt")


@unittest.skipUnless(REQUIRE_WEIGHTS or (torch is not None and os.path.exists(WEIGHTS)), "needs torch and the ThermoMPNN weights")
class ThermoMpnnMatchesUpstream(unittest.TestCase):
    def test_reproduces_the_authors_published_2ocj_predictions(self):
        from tools.model_server_app.routers.thermompnn import ThermoMpnnRequest, predict_thermompnn_sync

        with open(os.path.join(EXAMPLES, "2OCJ.pdb"), encoding="utf-8") as fh:
            pdb = "".join(line for line in fh if line.startswith("ATOM") and line[21] == "A")
        numbers, seen = [], set()
        for line in pdb.splitlines():
            if line[12:16].strip() == "CA" and line[22:27] not in seen:
                seen.add(line[22:27])
                numbers.append(int(line[22:26]))
        with open(os.path.join(EXAMPLES, "ThermoMPNN_inference_2OCJ.csv"), encoding="utf-8") as fh:
            rows = list(csv.DictReader(fh))

        for row in rows[::500]:
            mutation = f"{row['wildtype']}A{numbers[int(row['position'])]}{row['mutation']}"
            result = predict_thermompnn_sync(ThermoMpnnRequest(pdb_content=pdb, mutation=mutation, chain="A"))
            self.assertAlmostEqual(result["ddG"], float(row["ddG_pred"]), delta=0.002, msg=mutation)

    def test_refuses_a_checkpoint_that_does_not_match_the_model_exactly(self):
        from tools.model_server_app.routers import thermompnn as T

        real_load = torch.load

        def drop_a_layer(*args, **kwargs):
            checkpoint = real_load(*args, **kwargs)
            state = checkpoint.get("state_dict", checkpoint)
            for key in [k for k in state if "light_attention" in k]:
                del state[key]
            return checkpoint

        with mock.patch.object(T, "_official_model", None), mock.patch.object(T, "_model_loaded", False), mock.patch.object(T, "_model_load_error", None), mock.patch.object(torch, "load", drop_a_layer):
            self.assertIsNone(T.get_official_model())
            self.assertIn("does not match", T._model_load_error)


STABILITY_ORACLE_WEIGHTS = os.path.join(ROOT, "model_server_app", "checkpoints", "stability_oracle_cdna117k.pt")


@unittest.skipUnless(REQUIRE_WEIGHTS or (torch is not None and os.path.exists(STABILITY_ORACLE_WEIGHTS)), "needs torch and the StabilityOracle weights")
class StabilityOracleFollowsItsAuthors(unittest.TestCase):
    """
    The authors' published predictions for p53 on 2OCJ (their data/predictions/SO/p53.csv).

    Not an exact match by design: their charge method is not identified, so the recipe reaches about r 0.8 on variants it was not
    built from. This pins the two things that were wrong and invisible: the sign and scale of the value, and the inputs. With the
    previous inputs, the same comparison gave a negative correlation.
    """

    PUBLISHED = {
        "Q104H": 0.119, "T123A": 0.025, "F134L": 0.794, "A129S": -0.032, "T150P": 0.070, "D148E": 0.018, "H168R": 0.641,
        "Q165K": 0.046, "R175H": 1.088, "L206S": 0.793, "I195T": 1.640, "M237I": 0.198, "D228E": -0.081, "R249S": 0.771,
    }

    def test_tracks_the_published_values_with_the_published_sign_and_scale(self):
        import numpy as np
        from tools.model_server_app.routers.stabilityoracle import StabilityOracleRequest, predict_stabilityoracle_sync

        with open(os.path.join(EXAMPLES, "2OCJ.pdb"), encoding="utf-8") as fh:
            pdb = fh.read()
        ours, published = [], []
        for mutation, value in self.PUBLISHED.items():
            request = StabilityOracleRequest(sequence="", position=int(mutation[1:-1]), wt=mutation[0], mut=mutation[-1], wtPdb=pdb, chain="A")
            ours.append(predict_stabilityoracle_sync(request)["ddG"])
            published.append(value)
        ours, published = np.array(ours), np.array(published)
        self.assertGreater(np.corrcoef(ours, published)[0, 1], 0.7)
        self.assertLess(np.abs(ours - published).mean(), 0.35)
        # R175H is a known destabilizing p53 mutation: positive means destabilizing, as everywhere in the app.
        self.assertGreater(ours[list(self.PUBLISHED).index("R175H")], 0.5)


def _load_protein_mpnn_utils():
    thermompnn_dir = os.path.join(ROOT, "thermompnn")
    if thermompnn_dir not in sys.path:
        sys.path.insert(0, thermompnn_dir)
    import protein_mpnn_utils

    return protein_mpnn_utils


def _ref_tied_featurize_single(entry, device):
    import numpy as np

    alphabet = "ACDEFGHIKLMNPQRSTVWYX"
    L_max = len(entry["seq"])
    X = np.zeros([1, L_max, 4, 3])
    residue_idx = -100 * np.ones([1, L_max], dtype=np.int32)
    chain_M = np.zeros([1, L_max], dtype=np.int32)
    pssm_coef_all = np.zeros([1, L_max], dtype=np.float32)
    pssm_bias_all = np.zeros([1, L_max, 21], dtype=np.float32)
    pssm_log_odds_all = 10000.0 * np.ones([1, L_max, 21], dtype=np.float32)
    chain_M_pos = np.zeros([1, L_max], dtype=np.int32)
    bias_by_res_all = np.zeros([1, L_max, 21], dtype=np.float32)
    chain_encoding_all = np.zeros([1, L_max], dtype=np.int32)
    S = np.zeros([1, L_max], dtype=np.int32)
    omit_AA_mask = np.zeros([1, L_max, len(alphabet)], dtype=np.int32)

    masked_chains = [item[-1:] for item in list(entry) if item[:10] == "seq_chain_"]
    x_chain_list, chain_mask_list, chain_seq_list, chain_encoding_list = [], [], [], []
    masked_chain_length_list, fixed_position_mask_list, omit_AA_mask_list = [], [], []
    pssm_coef_list, pssm_bias_list, pssm_log_odds_list, bias_by_res_list = [], [], [], []
    c = 1
    l0 = 0
    l1 = 0
    for letter in masked_chains:
        chain_seq = "".join([a if a != "-" else "X" for a in entry[f"seq_chain_{letter}"]])
        chain_length = len(chain_seq)
        masked_chain_length_list.append(chain_length)
        chain_coords = entry[f"coords_chain_{letter}"]
        x_chain = np.stack(
            [
                chain_coords[key]
                for key in [
                    f"N_chain_{letter}",
                    f"CA_chain_{letter}",
                    f"C_chain_{letter}",
                    f"O_chain_{letter}",
                ]
            ],
            1,
        )
        x_chain_list.append(x_chain)
        chain_mask_list.append(np.ones(chain_length))
        chain_seq_list.append(chain_seq)
        chain_encoding_list.append(c * np.ones(chain_length))
        l1 += chain_length
        residue_idx[0, l0:l1] = 100 * (c - 1) + np.arange(l0, l1)
        l0 += chain_length
        c += 1
        fixed_position_mask_list.append(np.ones(chain_length))
        omit_AA_mask_list.append(np.zeros([chain_length, len(alphabet)], np.int32))
        pssm_coef_list.append(np.zeros(chain_length))
        pssm_bias_list.append(np.zeros([chain_length, 21]))
        pssm_log_odds_list.append(10000.0 * np.ones([chain_length, 21]))
        bias_by_res_list.append(np.zeros([chain_length, 21]))

    X[0, :, :, :] = np.concatenate(x_chain_list, 0)
    all_sequence = "".join(chain_seq_list)
    chain_M[0, :] = np.concatenate(chain_mask_list, 0)
    chain_M_pos[0, :] = np.concatenate(fixed_position_mask_list, 0)
    omit_AA_mask[0] = np.concatenate(omit_AA_mask_list, 0)
    chain_encoding_all[0, :] = np.concatenate(chain_encoding_list, 0)
    pssm_coef_all[0, :] = np.concatenate(pssm_coef_list, 0)
    pssm_bias_all[0, :] = np.concatenate(pssm_bias_list, 0)
    pssm_log_odds_all[0, :] = np.concatenate(pssm_log_odds_list, 0)
    bias_by_res_all[0, :] = np.concatenate(bias_by_res_list, 0)
    S[0, : len(all_sequence)] = np.asarray([alphabet.index(a) for a in all_sequence], dtype=np.int32)

    isnan = np.isnan(X)
    mask = np.isfinite(np.sum(X, (2, 3))).astype(np.float32)
    X[isnan] = 0.0

    jumps = ((residue_idx[:, 1:] - residue_idx[:, :-1]) == 1).astype(np.float32)
    phi_mask = np.pad(jumps, [[0, 0], [1, 0]])
    psi_mask = np.pad(jumps, [[0, 0], [0, 1]])
    omega_mask = np.pad(jumps, [[0, 0], [0, 1]])
    dihedral_mask = np.concatenate([phi_mask[:, :, None], psi_mask[:, :, None], omega_mask[:, :, None]], -1)

    return (
        torch.from_numpy(X).to(dtype=torch.float32, device=device),
        torch.from_numpy(S).to(dtype=torch.long, device=device),
        torch.from_numpy(mask).to(dtype=torch.float32, device=device),
        np.array([L_max], dtype=np.int32),
        torch.from_numpy(chain_M).to(dtype=torch.float32, device=device),
        torch.from_numpy(chain_encoding_all).to(dtype=torch.long, device=device),
        [list(masked_chains)],
        [[]],
        [list(masked_chains)],
        [masked_chain_length_list],
        torch.from_numpy(chain_M_pos).to(dtype=torch.float32, device=device),
        torch.from_numpy(omit_AA_mask).to(dtype=torch.float32, device=device),
        torch.from_numpy(residue_idx).to(dtype=torch.long, device=device),
        torch.from_numpy(dihedral_mask).to(dtype=torch.float32, device=device),
        [[]],
        torch.from_numpy(pssm_coef_all).to(dtype=torch.float32, device=device),
        torch.from_numpy(pssm_bias_all).to(dtype=torch.float32, device=device),
        torch.from_numpy(pssm_log_odds_all).to(dtype=torch.float32, device=device),
        torch.from_numpy(bias_by_res_all).to(dtype=torch.float32, device=device),
        torch.from_numpy(np.ones(L_max)).to(dtype=torch.float32, device=device),
    )


@unittest.skipIf(torch is None, "needs torch")
class ProteinMpnnVectorizedTilingParity(unittest.TestCase):
    def _make_model(self, ca_only=False, seed=42):
        pmu = _load_protein_mpnn_utils()
        torch.manual_seed(seed)
        model = pmu.ProteinMPNN(
            ca_only=ca_only,
            num_letters=21,
            node_features=128,
            edge_features=128,
            hidden_dim=128,
            num_encoder_layers=3,
            num_decoder_layers=3,
            k_neighbors=48,
            augment_eps=0.0,
            dropout=0.0,
        )
        model.eval()
        return pmu, model

    def _ref_patches(self, pmu):
        import numpy as np
        import torch.nn.functional as F

        def ref_pos_forward(self_mod, offset, mask):
            d = torch.clip(offset + self_mod.max_relative_feature, 0, 2 * self_mod.max_relative_feature) * mask + (
                1 - mask
            ) * (2 * self_mod.max_relative_feature + 1)
            d_onehot = F.one_hot(d, 2 * self_mod.max_relative_feature + 1 + 1)
            return self_mod.linear(d_onehot.float())

        def ref_dist(self_mod, X, mask, eps=1e-6):
            mask_2D = torch.unsqueeze(mask, 1) * torch.unsqueeze(mask, 2)
            dX = torch.unsqueeze(X, 1) - torch.unsqueeze(X, 2)
            D = mask_2D * torch.sqrt(torch.sum(dX**2, 3) + eps)
            D_max, _ = torch.max(D, -1, keepdim=True)
            D_adjust = D + (1.0 - mask_2D) * D_max
            return torch.topk(D_adjust, np.minimum(self_mod.top_k, X.shape[1]), dim=-1, largest=False)

        def ref_pf_forward(self_mod, X, mask, residue_idx, chain_labels):
            if self_mod.augment_eps > 0:
                X = X + self_mod.augment_eps * torch.randn_like(X)
            b = X[:, :, 1, :] - X[:, :, 0, :]
            c = X[:, :, 2, :] - X[:, :, 1, :]
            a = torch.cross(b, c, dim=-1)
            Cb = -0.58273431 * a + 0.56802827 * b - 0.54067466 * c + X[:, :, 1, :]
            Ca, N, C, O = X[:, :, 1, :], X[:, :, 0, :], X[:, :, 2, :], X[:, :, 3, :]
            D_neighbors, E_idx = self_mod._dist(Ca, mask)
            RBF_all = [
                self_mod._rbf(D_neighbors),
                self_mod._get_rbf(N, N, E_idx),
                self_mod._get_rbf(C, C, E_idx),
                self_mod._get_rbf(O, O, E_idx),
                self_mod._get_rbf(Cb, Cb, E_idx),
                self_mod._get_rbf(Ca, N, E_idx),
                self_mod._get_rbf(Ca, C, E_idx),
                self_mod._get_rbf(Ca, O, E_idx),
                self_mod._get_rbf(Ca, Cb, E_idx),
                self_mod._get_rbf(N, C, E_idx),
                self_mod._get_rbf(N, O, E_idx),
                self_mod._get_rbf(N, Cb, E_idx),
                self_mod._get_rbf(Cb, C, E_idx),
                self_mod._get_rbf(Cb, O, E_idx),
                self_mod._get_rbf(O, C, E_idx),
                self_mod._get_rbf(N, Ca, E_idx),
                self_mod._get_rbf(C, Ca, E_idx),
                self_mod._get_rbf(O, Ca, E_idx),
                self_mod._get_rbf(Cb, Ca, E_idx),
                self_mod._get_rbf(C, N, E_idx),
                self_mod._get_rbf(O, N, E_idx),
                self_mod._get_rbf(Cb, N, E_idx),
                self_mod._get_rbf(C, Cb, E_idx),
                self_mod._get_rbf(O, Cb, E_idx),
                self_mod._get_rbf(C, O, E_idx),
            ]
            RBF_all = torch.cat(tuple(RBF_all), dim=-1)
            R_neighbors = pmu.gather_nodes(residue_idx[:, :, None], E_idx)[:, :, :, 0]
            offset = residue_idx[:, :, None] - R_neighbors
            C_neighbors = pmu.gather_nodes(chain_labels[:, :, None], E_idx)[:, :, :, 0]
            E_chains = (chain_labels[:, :, None] == C_neighbors).long()
            E_positional = self_mod.embeddings(offset.long(), E_chains)
            E = self_mod.norm_edges(self_mod.edge_embedding(torch.cat((E_positional, RBF_all), -1)))
            return E, E_idx

        def ref_enc_forward(self_mod, h_V, h_E, E_idx, mask_V=None, mask_attend=None):
            h_EV = pmu.cat_neighbors_nodes(h_V, h_E, E_idx)
            h_V_expand = h_V.unsqueeze(-2).expand(-1, -1, h_EV.size(-2), -1)
            h_message = self_mod.W3(self_mod.act(self_mod.W2(self_mod.act(self_mod.W1(torch.cat([h_V_expand, h_EV], -1))))))
            if mask_attend is not None:
                h_message = mask_attend.unsqueeze(-1) * h_message
            dh = torch.sum(h_message, -2) / self_mod.scale
            h_V = self_mod.norm1(h_V + self_mod.dropout1(dh))
            h_V = self_mod.norm2(h_V + self_mod.dropout2(self_mod.dense(h_V)))
            if mask_V is not None:
                h_V = mask_V.unsqueeze(-1) * h_V
            h_EV = pmu.cat_neighbors_nodes(h_V, h_E, E_idx)
            h_V_expand = h_V.unsqueeze(-2).expand(-1, -1, h_EV.size(-2), -1)
            h_message = self_mod.W13(self_mod.act(self_mod.W12(self_mod.act(self_mod.W11(torch.cat([h_V_expand, h_EV], -1))))))
            h_E = self_mod.norm3(h_E + self_mod.dropout3(h_message))
            return h_V, h_E

        def ref_mpnn_forward(self_mod, X, S, mask, chain_M, residue_idx, chain_encoding_all, randn, use_input_decoding_order=False, decoding_order=None):
            E, E_idx = self_mod.features(X, mask, residue_idx, chain_encoding_all)
            h_V = torch.zeros((E.shape[0], E.shape[1], E.shape[-1]), device=E.device)
            h_E = self_mod.W_e(E)
            mask_attend = pmu.gather_nodes(mask.unsqueeze(-1), E_idx).squeeze(-1)
            mask_attend = mask.unsqueeze(-1) * mask_attend
            for layer in self_mod.encoder_layers:
                h_V, h_E = layer(h_V, h_E, E_idx, mask, mask_attend)
            h_S = self_mod.W_s(S)
            h_ES = pmu.cat_neighbors_nodes(h_S, h_E, E_idx)
            mask_1D = mask.view([mask.size(0), mask.size(1), 1, 1])
            all_hidden = []
            for layer in self_mod.decoder_layers:
                h_ESV = mask_1D * pmu.cat_neighbors_nodes(h_V, h_ES, E_idx)
                h_V = layer(h_V, h_ESV, mask)
                all_hidden.append(h_V)
            log_probs = F.log_softmax(self_mod.W_out(h_V), dim=-1)
            return list(reversed(all_hidden)), h_S, log_probs

        return (
            (pmu.PositionalEncodings, "forward", ref_pos_forward),
            (pmu.ProteinFeatures, "_dist", ref_dist),
            (pmu.ProteinFeatures, "forward", ref_pf_forward),
            (pmu.EncLayer, "forward", ref_enc_forward),
            (pmu.ProteinMPNN, "forward", ref_mpnn_forward),
        )

    def test_peak_single_tensor_allocation_stays_under_30_mib_at_l1000(self):
        from torch.utils._python_dispatch import TorchDispatchMode

        class MaxAllocMode(TorchDispatchMode):
            def __init__(self):
                super().__init__()
                self.max_bytes = 0

            def _track(self, obj):
                if isinstance(obj, torch.Tensor):
                    nb = obj.untyped_storage().nbytes()
                    if nb > self.max_bytes:
                        self.max_bytes = nb
                elif isinstance(obj, (tuple, list)):
                    for item in obj:
                        self._track(item)
                elif isinstance(obj, dict):
                    for item in obj.values():
                        self._track(item)

            def __torch_dispatch__(self, func, types, args=(), kwargs=None):
                out = func(*args, **(kwargs or {}))
                self._track(out)
                return out

        _, model = self._make_model(ca_only=False, seed=0)
        L = 1000
        X = torch.randn(1, L, 4, 3)
        S = torch.randint(0, 20, (1, L))
        mask = torch.ones(1, L)
        chain_M = torch.ones(1, L)
        residue_idx = torch.arange(L).unsqueeze(0)
        chain_enc = torch.ones(1, L, dtype=torch.long)

        with torch.no_grad(), MaxAllocMode() as tracker:
            model(X, S, mask, chain_M, residue_idx, chain_enc, None)
        self.assertLess(tracker.max_bytes, 30 * 1024 * 1024)

    def test_state_dict_and_named_buffers_remain_unchanged(self):
        _, model = self._make_model(ca_only=False, seed=0)
        self.assertEqual(len(model.state_dict()), 118)
        self.assertEqual(list(model.named_buffers()), [])
        modules_to_check = [
            model,
            model.features,
            model.features.embeddings,
            *model.encoder_layers,
            *model.decoder_layers,
        ]
        for mod in modules_to_check:
            plain_tensors = [name for name, val in mod.__dict__.items() if isinstance(val, torch.Tensor)]
            self.assertEqual(plain_tensors, [], msg=f"unexpected tensor attributes on {type(mod).__name__}: {plain_tensors}")

    def test_tied_featurize_20_tuple_parity_validation_and_non_mutation(self):
        import numpy as np

        pmu = _load_protein_mpnn_utils()
        rng = np.random.default_rng(7)
        atoms = ("N", "CA", "C", "O")

        def make_entry(chain_seqs, use_ndarray):
            entry = {"name": "synth", "num_of_chains": len(chain_seqs), "seq": "".join(s for _, s in chain_seqs)}
            for letter, seq in chain_seqs:
                entry[f"seq_chain_{letter}"] = seq
                coords = {}
                for atom in atoms:
                    arr = rng.normal(size=(len(seq), 3)).astype(np.float32)
                    if len(seq) >= 3 and letter == "A" and atom == "O":
                        arr[1, 0] = np.nan
                    if len(seq) >= 4 and letter == "B" and atom == "C":
                        arr[2, 1] = np.inf
                    if len(seq) >= 4 and letter == "C" and atom == "N":
                        arr[1, 2] = -np.inf
                    coords[f"{atom}_chain_{letter}"] = arr if use_ndarray else arr.tolist()
                entry[f"coords_chain_{letter}"] = coords
            return entry

        cases = [
            ([("A", "AC-DE"), ("B", "FGHI"), ("C", "KLM-")], False),
            ([("A", "AC-DE"), ("B", "FGHI"), ("C", "KLM-")], True),
            ([("A", "M")], False),
            ([("A", "M")], True),
        ]
        for chain_seqs, use_ndarray in cases:
            entry = make_entry(chain_seqs, use_ndarray)
            expected = _ref_tied_featurize_single(entry, torch.device("cpu"))
            snapshots = {
                (letter, atom): np.array(entry[f"coords_chain_{letter}"][f"{atom}_chain_{letter}"], copy=True)
                for letter, _ in chain_seqs
                for atom in atoms
            }
            orig_keys = set(entry.keys())

            with mock.patch("copy.deepcopy", side_effect=AssertionError("copy.deepcopy must not run")):
                actual = pmu.tied_featurize([entry], torch.device("cpu"), None, None, None, None, None, None, ca_only=False)

            self.assertEqual(len(actual), 20)
            self.assertEqual(set(entry.keys()), orig_keys)
            for (letter, atom), snap in snapshots.items():
                after = np.asarray(entry[f"coords_chain_{letter}"][f"{atom}_chain_{letter}"], dtype=np.float32)
                self.assertTrue(np.array_equal(after, snap, equal_nan=True), msg=f"mutated {letter}/{atom}")

            for idx, (got, exp) in enumerate(zip(actual, expected)):
                self.assertIs(type(got), type(exp), msg=f"tuple[{idx}] type mismatch")
                if isinstance(exp, torch.Tensor):
                    self.assertEqual(got.dtype, exp.dtype, msg=f"tuple[{idx}] dtype mismatch")
                    self.assertEqual(got.shape, exp.shape, msg=f"tuple[{idx}] shape mismatch")
                    self.assertTrue(got.is_contiguous(), msg=f"tuple[{idx}] not contiguous")
                    self.assertTrue(
                        all(st > 0 for sz, st in zip(got.shape, got.stride()) if sz > 1),
                        msg=f"tuple[{idx}] has zero/negative stride {got.stride()}",
                    )
                    self.assertTrue(torch.equal(got, exp), msg=f"tuple[{idx}] value mismatch")
                elif isinstance(exp, np.ndarray):
                    self.assertEqual(got.dtype, exp.dtype, msg=f"tuple[{idx}] numpy dtype mismatch")
                    self.assertTrue(np.array_equal(got, exp), msg=f"tuple[{idx}] numpy value mismatch")
                else:
                    self.assertEqual(got, exp, msg=f"tuple[{idx}] value mismatch")

        self.assertEqual(actual[3].dtype, np.int32)
        self.assertEqual(actual[11].dtype, torch.float32)
        self.assertTrue(torch.all(actual[17] == 10000.0))
        self.assertEqual(actual[19].ndim, 1)

        bad_chars = ["B", "J", "O", "U", "Z", "a", "*", " ", "Ä", "α", "\u00ff"]
        for bad in bad_chars:
            bad_entry = make_entry([("A", bad)], False)
            with self.assertRaises(ValueError, msg=f"expected ValueError for {bad!r}"):
                pmu.tied_featurize([bad_entry], torch.device("cpu"), None, None, None, None, None, None, ca_only=False)

    def test_tied_featurize_rejects_mismatched_backbone_atom_shapes(self):
        import numpy as np

        pmu = _load_protein_mpnn_utils()
        rng = np.random.default_rng(13)
        atoms = ("N", "CA", "C", "O")

        def make_valid_entry():
            return {
                "name": "synth_shape",
                "num_of_chains": 1,
                "seq": "ACDEF",
                "seq_chain_A": "ACDEF",
                "coords_chain_A": {
                    f"{atom}_chain_A": rng.normal(size=(5, 3)).astype(np.float32) for atom in atoms
                },
            }

        # Each individual backbone atom with broadcastable (1, 3) or 1-D (3,) or wrong-length (4, 3) shape must raise ValueError.
        for atom in atoms:
            for bad_shape in ((1, 3), (3,), (4, 3), (5, 2)):
                entry = make_valid_entry()
                entry["coords_chain_A"][f"{atom}_chain_A"] = np.zeros(bad_shape, dtype=np.float32)
                with self.assertRaises(ValueError, msg=f"expected ValueError for {atom} shape {bad_shape}"):
                    pmu.tied_featurize([entry], torch.device("cpu"), None, None, None, None, None, None, ca_only=False)

        # All four atoms simultaneously having broadcastable (1, 3) shape must also raise ValueError.
        all_broadcast = make_valid_entry()
        for atom in atoms:
            all_broadcast["coords_chain_A"][f"{atom}_chain_A"] = np.zeros((1, 3), dtype=np.float32)
        with self.assertRaises(ValueError, msg="expected ValueError when all atoms have shape (1, 3)"):
            pmu.tied_featurize([all_broadcast], torch.device("cpu"), None, None, None, None, None, None, ca_only=False)

    def test_protein_features_float16_and_bfloat16_rbf_precision_and_dtype_matching(self):
        pmu = _load_protein_mpnn_utils()
        torch.manual_seed(42)

        L = 12
        t = torch.arange(L, dtype=torch.float32)
        ca = torch.stack(
            [3.8 * t + 0.17 * t * t, 1.5 * torch.sin(0.7 * t), 1.3 * torch.cos(0.5 * t)],
            dim=-1,
        )
        X_fp32 = torch.stack(
            [
                ca + torch.tensor([-1.4, 0.1, 0.0]),
                ca,
                ca + torch.tensor([1.5, -0.1, 0.0]),
                ca + torch.tensor([1.5, 1.1, 0.2]),
            ],
            dim=1,
        ).unsqueeze(0)
        mask_fp32 = torch.ones(1, L, dtype=torch.float32)
        res_idx = torch.arange(L, dtype=torch.long).unsqueeze(0)
        chain_enc = torch.ones(1, L, dtype=torch.long)

        pf_fp32 = pmu.ProteinFeatures(128, 128, top_k=12).eval()

        def ref_float32_rbf_forward(pf, X, mask):
            b = X[:, :, 1, :] - X[:, :, 0, :]
            c = X[:, :, 2, :] - X[:, :, 1, :]
            a = torch.cross(b, c, dim=-1)
            Cb = -0.58273431 * a + 0.56802827 * b - 0.54067466 * c + X[:, :, 1, :]
            Ca, N, C, O = X[:, :, 1, :], X[:, :, 0, :], X[:, :, 2, :], X[:, :, 3, :]
            D_neighbors, E_idx = pf._dist(Ca, mask)
            RBF_all = torch.cat(
                (
                    pf._rbf(D_neighbors),
                    pf._get_rbf(N, N, E_idx),
                    pf._get_rbf(C, C, E_idx),
                    pf._get_rbf(O, O, E_idx),
                    pf._get_rbf(Cb, Cb, E_idx),
                    pf._get_rbf(Ca, N, E_idx),
                    pf._get_rbf(Ca, C, E_idx),
                    pf._get_rbf(Ca, O, E_idx),
                    pf._get_rbf(Ca, Cb, E_idx),
                    pf._get_rbf(N, C, E_idx),
                    pf._get_rbf(N, O, E_idx),
                    pf._get_rbf(N, Cb, E_idx),
                    pf._get_rbf(Cb, C, E_idx),
                    pf._get_rbf(Cb, O, E_idx),
                    pf._get_rbf(O, C, E_idx),
                    pf._get_rbf(N, Ca, E_idx),
                    pf._get_rbf(C, Ca, E_idx),
                    pf._get_rbf(O, Ca, E_idx),
                    pf._get_rbf(Cb, Ca, E_idx),
                    pf._get_rbf(C, N, E_idx),
                    pf._get_rbf(O, N, E_idx),
                    pf._get_rbf(Cb, N, E_idx),
                    pf._get_rbf(C, Cb, E_idx),
                    pf._get_rbf(O, Cb, E_idx),
                    pf._get_rbf(C, O, E_idx),
                ),
                dim=-1,
            )
            R_neighbors = pmu.gather_nodes(res_idx[:, :, None], E_idx)[:, :, :, 0]
            offset = res_idx[:, :, None] - R_neighbors
            C_neighbors = pmu.gather_nodes(chain_enc[:, :, None], E_idx)[:, :, :, 0]
            E_chains = (chain_enc[:, :, None] == C_neighbors).long()
            E_pos = pf.embeddings(offset.long(), E_chains)
            w_dtype = pf.edge_embedding.weight.dtype
            E = pf.norm_edges(pf.edge_embedding(torch.cat((E_pos.to(w_dtype), RBF_all.to(w_dtype)), -1)))
            return E, E_idx

        with torch.no_grad():
            E_fp32_ref, idx_fp32_ref = pf_fp32(X_fp32, mask_fp32, res_idx, chain_enc)

            for dt, rbf_tol, fp32_tol in ((torch.float16, 5e-3, 5e-2), (torch.bfloat16, 3.5e-2, 3e-1)):
                X_dt = X_fp32.to(dt)
                mask_dt = mask_fp32.to(dt)

                # Matching-dtype weights: RBF must stay in float32 before casting to weight dtype.
                pf_dt = pmu.ProteinFeatures(128, 128, top_k=12).eval()
                pf_dt.load_state_dict(pf_fp32.state_dict())
                pf_dt = pf_dt.to(dt)

                E_dt, idx_dt = pf_dt(X_dt, mask_dt, res_idx, chain_enc)
                E_dt_exp, idx_dt_exp = ref_float32_rbf_forward(pf_dt, X_dt, mask_dt)

                self.assertEqual(E_dt.dtype, dt)
                self.assertTrue(torch.isfinite(E_dt).all(), msg=f"non-finite output for {dt}")
                self.assertTrue(torch.equal(idx_dt, idx_dt_exp), msg=f"E_idx mismatch for {dt}")
                self.assertTrue(torch.equal(idx_dt, idx_fp32_ref), msg=f"E_idx vs fp32 mismatch for {dt}")
                self.assertLess(
                    (E_dt.float() - E_dt_exp.float()).abs().max().item(),
                    rbf_tol,
                    msg=f"RBF precision drift for matching-dtype {dt}",
                )
                self.assertLess(
                    (E_dt.float() - E_fp32_ref).abs().max().item(),
                    fp32_tol,
                    msg=f"accuracy drift vs fp32 for matching-dtype {dt}",
                )

                # Low-precision coordinates with float32 weights must not fail with dtype mismatch.
                E_mixed, idx_mixed = pf_fp32(X_dt, mask_dt, res_idx, chain_enc)
                E_mixed_exp, _ = ref_float32_rbf_forward(pf_fp32, X_dt, mask_dt)
                self.assertEqual(E_mixed.dtype, torch.float32)
                self.assertTrue(torch.isfinite(E_mixed).all(), msg=f"non-finite mixed output for {dt}")
                self.assertTrue(torch.equal(idx_mixed, idx_fp32_ref))
                self.assertLess(
                    (E_mixed - E_mixed_exp).abs().max().item(),
                    2e-5,
                    msg=f"mixed-precision drift for {dt} coords with fp32 weights",
                )

                # Mismatched positional embedding dtype vs edge_embedding dtype must cast E_pos_tile cleanly.
                pf_split = pmu.ProteinFeatures(128, 128, top_k=12).eval()
                pf_split.load_state_dict(pf_fp32.state_dict())
                pf_split = pf_split.to(dt)
                pf_split.embeddings = pf_split.embeddings.to(torch.float32)
                E_split, _ = pf_split(X_dt, mask_dt, res_idx, chain_enc)
                self.assertEqual(E_split.dtype, dt)
                self.assertLess(
                    (E_split.float() - E_dt.float()).abs().max().item(),
                    rbf_tol,
                    msg=f"E_pos_tile cast drift for {dt}",
                )

    def test_numerical_parity_across_lengths_batches_gaps_ca_only_autograd_and_public_methods(self):
        import contextlib
        import numpy as np

        pmu, model = self._make_model(ca_only=False, seed=42)
        patches = self._ref_patches(pmu)

        for L in (1, 10, 127, 129, 513):
            for B in ((1, 2) if L in (10, 129) else (1,)):
                torch.manual_seed(100 + L * 10 + B)
                X = torch.randn(B, L, 4, 3)
                S = torch.randint(0, 21, (B, L))
                mask = torch.ones(B, L)
                res_idx = torch.arange(L).unsqueeze(0).repeat(B, 1)
                chain_enc = torch.ones(B, L, dtype=torch.long)
                if L >= 10:
                    mask[:, L // 3] = 0.0
                    X[:, L // 3, :, :] = 0.0
                    mask[:, L // 2] = 0.5
                    res_idx[:, L // 2 :] += 100
                    chain_enc[:, L // 2 :] = 2
                if B == 2:
                    mask[1, L - 2 :] = 0.0
                    X[1, L - 2 :, :, :] = 0.0
                chain_M = torch.ones(B, L)

                with torch.no_grad(), contextlib.ExitStack() as stack:
                    for obj, attr, fn in patches:
                        stack.enter_context(mock.patch.object(obj, attr, fn))
                    d_ref, e_ref = model.features._dist(X[:, :, 1, :], mask)
                    h_ref, s_ref, lp_ref = model(X, S, mask, chain_M, res_idx, chain_enc, None)

                with torch.no_grad():
                    d_got, e_got = model.features._dist(X[:, :, 1, :], mask)
                    h_got, s_got, lp_got = model(X, S, mask, chain_M, res_idx, chain_enc, None)

                self.assertTrue(torch.equal(d_got, d_ref), msg=f"D_neighbors mismatch L={L} B={B}")
                self.assertTrue(torch.equal(e_got, e_ref), msg=f"E_idx mismatch L={L} B={B}")
                self.assertTrue(torch.equal(s_got, s_ref), msg=f"h_S mismatch L={L} B={B}")
                self.assertEqual(len(h_got), len(h_ref))
                max_dh = max((a - b).abs().max().item() for a, b in zip(h_got, h_ref))
                max_dlp = (lp_got - lp_ref).abs().max().item()
                self.assertLess(max_dh, 2e-5, msg=f"all_hidden delta {max_dh} L={L} B={B}")
                self.assertLess(max_dlp, 5e-5, msg=f"log_probs delta {max_dlp} L={L} B={B}")

        # ca_only=True path
        _, ca_model = self._make_model(ca_only=True, seed=99)
        torch.manual_seed(202)
        X_ca = torch.randn(1, 24, 3)
        S_ca = torch.randint(0, 21, (1, 24))
        m_ca = torch.ones(1, 24)
        m_ca[0, 5] = 0.0
        X_ca[0, 5] = 0.0
        ri_ca = torch.arange(24).unsqueeze(0)
        ce_ca = torch.ones(1, 24, dtype=torch.long)
        with torch.no_grad(), contextlib.ExitStack() as stack:
            for obj, attr, fn in patches:
                stack.enter_context(mock.patch.object(obj, attr, fn))
            h_ca_ref, _, lp_ca_ref = ca_model(X_ca, S_ca, m_ca, m_ca, ri_ca, ce_ca, None)
        with torch.no_grad():
            h_ca_got, _, lp_ca_got = ca_model(X_ca, S_ca, m_ca, m_ca, ri_ca, ce_ca, None)
        self.assertLess(max((a - b).abs().max().item() for a, b in zip(h_ca_got, h_ca_ref)), 2e-5)
        self.assertLess((lp_ca_got - lp_ca_ref).abs().max().item(), 5e-5)

        # Autograd .backward() parity
        for param in model.parameters():
            param.requires_grad_(True)
        torch.manual_seed(303)
        X_g_ref = torch.randn(1, 35, 4, 3, requires_grad=True)
        X_g_got = X_g_ref.detach().clone().requires_grad_(True)
        S_g = torch.randint(0, 20, (1, 35))
        m_g = torch.ones(1, 35)
        m_g[0, 7] = 0.0
        cm_g = torch.ones(1, 35)
        ri_g = torch.arange(35).unsqueeze(0)
        ce_g = torch.ones(1, 35, dtype=torch.long)
        grad_targets = {
            "enc0_W1": model.encoder_layers[0].W1.weight,
            "enc0_W11": model.encoder_layers[0].W11.weight,
            "dec0_W1": model.decoder_layers[0].W1.weight,
            "edge_emb": model.features.edge_embedding.weight,
            "pos_emb": model.features.embeddings.linear.weight,
        }
        with torch.enable_grad():
            model.zero_grad()
            with contextlib.ExitStack() as stack:
                for obj, attr, fn in patches:
                    stack.enter_context(mock.patch.object(obj, attr, fn))
                h_r, _, lp_r = model(X_g_ref, S_g, m_g, cm_g, ri_g, ce_g, None)
                (lp_r.sum() + h_r[0].sum()).backward()
            ref_grads = {k: v.grad.detach().clone() for k, v in grad_targets.items()}

            model.zero_grad()
            h_g, _, lp_g = model(X_g_got, S_g, m_g, cm_g, ri_g, ce_g, None)
            (lp_g.sum() + h_g[0].sum()).backward()
            self.assertLess((X_g_got.grad - X_g_ref.grad).abs().max().item(), 5e-4)
            for name, param in grad_targets.items():
                self.assertLess((param.grad - ref_grads[name]).abs().max().item(), 5e-4, msg=f"grad mismatch {name}")

        # Public methods: sample, tied_sample, conditional_probs, unconditional_probs
        torch.manual_seed(404)
        L_pub = 18
        X_p = torch.randn(1, L_pub, 4, 3)
        S_p = torch.randint(0, 20, (1, L_pub))
        m_p = torch.ones(1, L_pub)
        m_p[0, 4] = 0.0
        X_p[0, 4] = 0.0
        cm_p = torch.ones(1, L_pub)
        cm_pos_p = torch.ones(1, L_pub)
        ri_p = torch.arange(L_pub).unsqueeze(0)
        ce_p = torch.ones(1, L_pub, dtype=torch.long)
        randn_p = torch.randn(1, L_pub)
        omit_np = np.zeros(21, dtype=np.float32)
        bias_np = np.zeros(21, dtype=np.float32)
        bias_res = torch.zeros(1, L_pub, 21)
        tied_pos = [[0, 1]]
        tied_beta = torch.ones(L_pub)

        def run_public():
            torch.manual_seed(505)
            smp = model.sample(
                X_p, randn_p, S_p, cm_p, ce_p, ri_p, mask=m_p, temperature=1.0,
                omit_AAs_np=omit_np, bias_AAs_np=bias_np, chain_M_pos=cm_pos_p,
                omit_AA_mask=None, pssm_coef=None, pssm_bias=None, pssm_multi=0.0,
                pssm_log_odds_flag=False, pssm_log_odds_mask=None, pssm_bias_flag=False,
                bias_by_res=bias_res,
            )
            torch.manual_seed(606)
            tsmp = model.tied_sample(
                X_p, randn_p, S_p, cm_p, ce_p, ri_p, mask=m_p, temperature=1.0,
                omit_AAs_np=omit_np, bias_AAs_np=bias_np, chain_M_pos=cm_pos_p,
                omit_AA_mask=None, pssm_coef=None, pssm_bias=None, pssm_multi=0.0,
                pssm_log_odds_flag=False, pssm_log_odds_mask=None, pssm_bias_flag=False,
                tied_pos=tied_pos, tied_beta=tied_beta, bias_by_res=bias_res,
            )
            cp_f = model.conditional_probs(X_p, S_p, m_p, cm_p, ri_p, ce_p, randn_p, backbone_only=False)
            cp_t = model.conditional_probs(X_p, S_p, m_p, cm_p, ri_p, ce_p, randn_p, backbone_only=True)
            up = model.unconditional_probs(X_p, m_p, ri_p, ce_p)
            return smp, tsmp, cp_f, cp_t, up

        with torch.no_grad(), contextlib.ExitStack() as stack:
            for obj, attr, fn in patches:
                stack.enter_context(mock.patch.object(obj, attr, fn))
            ref_smp, ref_tsmp, ref_cpf, ref_cpt, ref_up = run_public()
        with torch.no_grad():
            got_smp, got_tsmp, got_cpf, got_cpt, got_up = run_public()

        self.assertTrue(torch.equal(got_smp["S"], ref_smp["S"]))
        self.assertTrue(torch.equal(got_smp["decoding_order"], ref_smp["decoding_order"]))
        self.assertLess((got_smp["probs"] - ref_smp["probs"]).abs().max().item(), 5e-5)
        self.assertTrue(torch.equal(got_tsmp["S"], ref_tsmp["S"]))
        self.assertTrue(torch.equal(got_tsmp["decoding_order"], ref_tsmp["decoding_order"]))
        self.assertLess((got_tsmp["probs"] - ref_tsmp["probs"]).abs().max().item(), 5e-5)
        self.assertLess((got_cpf - ref_cpf).abs().max().item(), 5e-5)
        self.assertLess((got_cpt - ref_cpt).abs().max().item(), 5e-5)
        self.assertLess((got_up - ref_up).abs().max().item(), 5e-5)


if __name__ == "__main__":
    unittest.main()
