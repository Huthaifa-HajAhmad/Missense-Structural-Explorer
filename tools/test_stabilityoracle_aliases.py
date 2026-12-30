from concurrent.futures import ThreadPoolExecutor
import os
import sys
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

try:
    import torch
    import torch.nn.functional as F
except ImportError:  # the sidecar's heavy dependencies are not installed here
    torch = None
    F = None

try:
    from tools.model_server_app.routers.stabilityoracle import canonical_residue_name
except ImportError:  # the sidecar's heavy dependencies are not installed here
    canonical_residue_name = None

ROOT = os.path.abspath(os.path.dirname(__file__))
# Set in CI. There a missing checkpoint must fail, because a skipped check cannot catch a silently broken model.
REQUIRE_WEIGHTS = os.environ.get("REQUIRE_MODEL_WEIGHTS") == "1"
EXAMPLES = os.path.join(ROOT, "thermompnn", "examples")
STABILITY_ORACLE_WEIGHTS = os.environ.get(
    "STABILITY_ORACLE_WEIGHTS_PATH",
    os.path.join(ROOT, "model_server_app", "checkpoints", "stability_oracle_cdna117k.pt"),
)


@unittest.skipIf(canonical_residue_name is None, "sidecar dependencies not installed")
class CanonicalResidueNameTest(unittest.TestCase):
    def test_protonation_states_map_to_the_standard_residue(self):
        for renamed, standard in {
            "HID": "HIS", "HIE": "HIS", "HIP": "HIS", "CYX": "CYS", "CYM": "CYS",
            "ASH": "ASP", "GLH": "GLU", "LYN": "LYS",
        }.items():
            self.assertEqual(canonical_residue_name(renamed), standard)

    def test_standard_names_are_unchanged(self):
        for name in ("ALA", "HIS", "CYS", "ASP", "GLU", "LYS", "TRP"):
            self.assertEqual(canonical_residue_name(name), name)

    def test_every_alias_target_has_table_entries(self):
        import json
        from tools.model_server_app.routers import stabilityoracle

        path = os.path.join(os.path.dirname(stabilityoracle.__file__), "..", "data", "stability_oracle_inputs.json")
        with open(path, encoding="utf-8") as fh:
            tables = json.load(fh)
        prefixes = {key.split()[0] for key in tables["heavyCharge"]}
        for target in set(stabilityoracle._PROTONATION_ALIASES.values()):
            self.assertIn(target, prefixes)

    def test_read_chain_atoms_canonicalizes_protonation_aliases(self):
        from tools.model_server_app.routers.stabilityoracle import _read_chain_atoms

        pdb_line = "ATOM      1  CA  HSD A  42       1.000   2.000   3.000  1.00  0.00           C"
        atoms = _read_chain_atoms(pdb_line, "A")
        self.assertEqual(len(atoms), 1)
        self.assertEqual(atoms[0]["res_name"], "HIS")


@unittest.skipIf(canonical_residue_name is None, "sidecar dependencies not installed")
class ReadChainAtomsTest(unittest.TestCase):
    def test_nucleic_acid_atoms_are_left_out(self):
        from tools.model_server_app.routers.stabilityoracle import _read_chain_atoms

        pdb = "\n".join([
            "ATOM      1  CA  ARG A 273      11.000  12.000  13.000  1.00 20.00           C  ",
            "ATOM      2  P    DA B  10      12.000  13.000  14.000  1.00 20.00           P  ",
        ])
        atoms = _read_chain_atoms(pdb, "A")
        self.assertEqual([(a["chain"], a["res_name"]) for a in atoms], [("A", "ARG")])


def _ref_attention(attn_mod, x, attn_mask=None, attn_bias=None):
    B, N, C = x.shape
    qkv = (
        attn_mod.qkv(x)
        .reshape(B, N, 3, attn_mod.num_heads, C // attn_mod.num_heads)
        .permute(2, 0, 3, 1, 4)
    )
    q, k, v = qkv.unbind(0)
    attn = (q @ k.transpose(-2, -1)) * attn_mod.scale
    if attn_mask is not None:
        attn += attn_mask.unsqueeze(dim=1)
    if attn_bias is not None:
        attn += attn_bias
    if attn_mod.talk_head:
        attn = attn_mod.proj_pre(attn.permute(0, 2, 3, 1)).permute(0, 3, 1, 2)
    attn = attn.softmax(dim=-1)
    if attn_mod.talk_head:
        attn = attn_mod.proj_post(attn.permute(0, 2, 3, 1)).permute(0, 3, 1, 2)
    attn = attn_mod.attn_drop(attn)
    x = (attn @ v).transpose(1, 2).reshape(B, N, C)
    return attn_mod.proj_drop(attn_mod.proj(x))


def _ref_transformer_layer(layer, x, attn_mask, attn_bias, edge_type, local_mask, rbf_feat):
    if layer.use_attn_bias:
        if rbf_feat is None:
            rbf_feat = torch.exp(-(((attn_bias.unsqueeze(-1) - layer.rbf_mu) / layer.rbf_sigma) ** 2))
        attn_bias_feat = torch.cat((rbf_feat, layer.edge_type_emb(edge_type)), dim=-1)
        bias = layer.distance_encoder(attn_bias_feat).permute(0, 3, 1, 2)
    else:
        bias = None
    if layer.num_dist_mask == 0:
        first_attn_mask = attn_mask
        second_attn_mask = attn_mask
    elif layer.num_dist_mask == 1:
        first_attn_mask = attn_mask + local_mask
        second_attn_mask = attn_mask
    else:
        first_attn_mask = attn_mask + local_mask
        second_attn_mask = attn_mask + local_mask
    x = x + layer.drop_path0(
        layer.ls0(_ref_attention(layer.attn0, layer.norm0(x), attn_mask=first_attn_mask, attn_bias=bias))
    )
    x = x + layer.drop_path1(
        layer.ls1(_ref_attention(layer.attn, layer.norm1(x), attn_mask=second_attn_mask, attn_bias=bias))
    )
    x = x + layer.drop_path2(layer.ls2(layer.mlp(layer.norm2(x))))
    return x


def _ref_backbone_forward(bb, feats, atom_types, pp, coords, ca, mask):
    if feats[0] is None:
        h = bb.embed_atoms(atom_types)
        charge = pp[..., 0]
        charge_cat = torch.zeros_like(charge, dtype=torch.long)
        charge_cat = torch.where(charge > 0.5, 1, charge_cat)
        charge_cat = torch.where(charge < -0.5, -1, charge_cat)
        charge_delta = ((charge - charge_cat - 0.0915) / 0.1319).clamp(-3, 3)
        charge_cat[charge_cat == -1] = 2
        sasa = pp[..., 1]
        sasa_neutral = (sasa == 0).long()
        sasa_norm = (sasa / 10).clamp(-3, 3)
        h = (
            h
            + bb.charge_cat_embed(charge_cat)
            + bb.sasa_cat_embed(sasa_neutral)
            + bb.pp_linear(torch.stack([charge_delta, sasa_norm], dim=-1))
        )
        h_V = bb.W_v(torch.cat((h, pp), dim=-1))
    else:
        h_V = feats

    batchsize = h_V.shape[0]
    max_len = h_V.shape[1]
    full_len = int(max_len + bb.mb)
    if bb.mask_closest_atom:
        d = torch.norm(ca.unsqueeze(dim=1) - coords, dim=-1)
        mask = torch.where(d < 4.5, 0, mask)
    mask_node = bb.mask_node.reshape(1, 1, -1).repeat(batchsize, bb.mb, 1)
    input_data = torch.cat((bb.W_v(mask_node), h_V.reshape(batchsize, max_len, -1)), dim=1)
    l_neg = torch.finfo(h_V.dtype).min
    our_mask = mask.reshape(-1, max_len)
    our_mask = torch.cat([our_mask.new_ones(batchsize, bb.mb), our_mask], dim=1)
    attention_mask = torch.where(our_mask.unsqueeze(-1) * our_mask.unsqueeze(-2) > 0.5, 0, l_neg)
    location = torch.cat((ca.reshape(batchsize, bb.mb, -1), coords.reshape(batchsize, max_len, -1)), dim=1)
    relative_dis = (location.unsqueeze(-3) - location.unsqueeze(-2)).norm(dim=-1)
    edge_type = h_V.new_zeros([batchsize, full_len, full_len], dtype=torch.long)
    edge_type[relative_dis < bb.dt[0]] = 1
    edge_type[relative_dis < bb.dt[1]] = 2
    edge_type[relative_dis < bb.dt[2]] = 3
    local_mask = torch.where(relative_dis < bb.dt[0], 0, l_neg)

    x = input_data
    layers = bb.layers
    if len(layers) > 1 and all(
        torch.equal(layer.rbf_mu, layers[0].rbf_mu) and torch.equal(layer.rbf_sigma, layers[0].rbf_sigma)
        for layer in layers[1:]
    ):
        shared_rbf = torch.exp(-(((relative_dis.unsqueeze(-1) - layers[0].rbf_mu) / layers[0].rbf_sigma) ** 2))
    else:
        shared_rbf = None
    for layer in layers:
        x = _ref_transformer_layer(layer, x, attention_mask, relative_dis, edge_type, local_mask, shared_rbf)

    h_pool = h_V.new_zeros((x.shape[0], bb.mb, x.shape[2]))
    for mb_index in range(bb.mb):
        head_mask = our_mask.bool() & (relative_dis[:, mb_index] < bb.pd)
    h_pool[:, mb_index, :] = (x * head_mask[..., None]).sum(dim=1) / head_mask.sum(dim=1, keepdim=True)
    pred_aa = bb.dense(bb.drop(h_pool))[:, 0, :]
    return x, pred_aa


def _ref_attention_block(blk, x):
    x = x + blk.drop_path1(blk.ls1(_ref_attention(blk.attn, blk.norm1(x))))
    x = x + blk.drop_path2(blk.ls2(blk.mlp(blk.norm2(x))))
    return x


def _ref_siamese_forward(model, feats, atom_types, pp, coords, ca, mask, aa_feats):
    aa_embeds = torch.cat([model.backbone.dense[-1].weight, model.add_aa], dim=0)
    local_env_feats, _ = _ref_backbone_forward(model.backbone, feats, atom_types, pp, coords, ca, mask)
    hidden = local_env_feats.shape[-1]
    aa_embeds = model.proj_clstoken(aa_embeds)
    from_aa = aa_embeds[aa_feats[:, 0].long()].reshape(-1, 1, hidden)
    to_aa = aa_embeds[aa_feats[:, 1].long()].reshape(-1, 1, hidden)
    bs = local_env_feats.shape[0]
    mutations = from_aa.shape[0] // bs
    from_feats = local_env_feats.unsqueeze(1).repeat(1, mutations, 1, 1).reshape(mutations * bs, -1, hidden)
    from_feats = torch.cat([from_aa, from_feats[:, 1:, :]], dim=1)
    to_feats = torch.cat([to_aa, from_feats[:, 1:, :]], dim=1)
    for blk in model.regression_attn:
        from_feats = _ref_attention_block(blk, from_feats)
    from_feats = model.proj1(from_feats.permute(0, 2, 1)).permute(0, 2, 1)
    for blk in model.regression_attn:
        to_feats = _ref_attention_block(blk, to_feats)
    to_feats = model.proj1(to_feats.permute(0, 2, 1)).permute(0, 2, 1)
    feat_delta = (to_feats - from_feats)[:, :1, :].mean(dim=1)
    return 2 * model.head(F.dropout(feat_delta, 0.0)).reshape(-1), None


def _make_seeded_model(seed=0):
    from tools.model_server_app.routers.stabilityoracle import StabilityOracleArgs
    from tools.model_server_app.stability_oracle_model import SiameseGraphormer

    torch.manual_seed(seed)
    model = SiameseGraphormer(StabilityOracleArgs()).eval()
    # Non-trivial BatchNorm1d eval statistics so differences in feat_delta show up directly.
    with torch.no_grad():
        model.head[1].running_mean.copy_(torch.randn_like(model.head[1].running_mean) * 0.1)
        model.head[1].running_var.copy_(torch.rand_like(model.head[1].running_var) * 0.5 + 0.5)
    return model


def _make_synthetic_env(K, S=512, M=1, seed=42, center=40.0, spread=4.0, dtype=None):
    if dtype is None:
        dtype = torch.float32
    gen = torch.Generator().manual_seed(seed)
    coords = torch.zeros(1, S, 3, dtype=dtype)
    atom_types = torch.zeros(1, S, dtype=torch.long)
    pp = torch.zeros(1, S, 2, dtype=dtype)
    mask = torch.zeros(1, S, dtype=dtype)
    if K > 0:
        coords[0, :K] = torch.randn((K, 3), generator=gen, dtype=dtype) * spread + center
        atom_types[0, :K] = torch.randint(0, 9, (K,), generator=gen)
        pp[0, :K] = torch.randn((K, 2), generator=gen, dtype=dtype)
        mask[0, :K] = 1.0
    ca = torch.full((1, 3), center, dtype=dtype)
    wt = torch.randint(0, 20, (M,), generator=gen)
    mut = (wt + torch.randint(1, 20, (M,), generator=gen)) % 20
    aa_feats = torch.stack([wt, mut], dim=-1)
    return coords, atom_types, pp, ca, mask, aa_feats


@unittest.skipUnless(REQUIRE_WEIGHTS or torch is not None, "needs torch")
class SiameseGraphormerTrimParityTest(unittest.TestCase):
    def test_aten_allocation_ceiling_at_k224(self):
        from torch.utils._python_dispatch import TorchDispatchMode

        class StorageAllocMeter(TorchDispatchMode):
            def __init__(self, initial_ptrs):
                super().__init__()
                self.seen_ptrs = set(initial_ptrs)
                self.total_new_bytes = 0
                self.peak_single_bytes = 0

            @staticmethod
            def _collect_ptrs(obj, out_set):
                if isinstance(obj, torch.Tensor):
                    st = obj.untyped_storage()
                    if st.nbytes() > 0:
                        out_set.add(st.data_ptr())
                elif isinstance(obj, (tuple, list)):
                    for item in obj:
                        StorageAllocMeter._collect_ptrs(item, out_set)
                elif isinstance(obj, dict):
                    for item in obj.values():
                        StorageAllocMeter._collect_ptrs(item, out_set)

            def _record(self, obj, in_ptrs, op_seen):
                if isinstance(obj, torch.Tensor):
                    st = obj.untyped_storage()
                    nb = st.nbytes()
                    if nb > 0:
                        ptr = st.data_ptr()
                        if ptr not in in_ptrs and ptr not in op_seen:
                            op_seen.add(ptr)
                            if nb > self.peak_single_bytes:
                                self.peak_single_bytes = nb
                        if ptr not in self.seen_ptrs:
                            self.seen_ptrs.add(ptr)
                            self.total_new_bytes += nb
                elif isinstance(obj, (tuple, list)):
                    for item in obj:
                        self._record(item, in_ptrs, op_seen)
                elif isinstance(obj, dict):
                    for item in obj.values():
                        self._record(item, in_ptrs, op_seen)

            def __torch_dispatch__(self, func, types, args=(), kwargs=None):
                in_ptrs = set()
                self._collect_ptrs(args, in_ptrs)
                if kwargs:
                    self._collect_ptrs(kwargs, in_ptrs)
                out = func(*args, **(kwargs or {}))
                self._record(out, in_ptrs, set())
                return out

        model = _make_seeded_model(seed=1)
        coords, atom_types, pp, ca, mask, aa_feats = _make_synthetic_env(224, S=512, M=1, seed=11)
        with torch.no_grad():
            model([None], atom_types, pp, coords, ca, mask, aa_feats)

        init_ptrs = {
            t.untyped_storage().data_ptr()
            for t in list(model.parameters()) + list(model.buffers()) + [coords, atom_types, pp, ca, mask, aa_feats]
            if t.untyped_storage().nbytes() > 0
        }
        with torch.no_grad(), StorageAllocMeter(init_ptrs) as meter:
            model([None], atom_types, pp, coords, ca, mask, aa_feats)

        self.assertLess(
            meter.total_new_bytes,
            25 * 1024 * 1024,
            msg=f"total new ATen storage {meter.total_new_bytes / (1024 ** 2):.2f} MiB exceeds 25 MiB ceiling",
        )
        self.assertLess(
            meter.peak_single_bytes,
            3 * 1024 * 1024,
            msg=f"peak single ATen buffer {meter.peak_single_bytes / (1024 ** 2):.2f} MiB exceeds 3 MiB ceiling",
        )

    def test_state_dict_buffers_and_zero_unregistered_tensors(self):
        model = _make_seeded_model(seed=2)
        coords, atom_types, pp, ca, mask, aa_feats = _make_synthetic_env(224, S=512, M=1, seed=22)
        with torch.no_grad():
            model([None], atom_types, pp, coords, ca, mask, aa_feats)
            model.backbone([None], atom_types, pp, coords, ca, mask)

        self.assertEqual(len(model.state_dict()), 148)
        self.assertEqual(len(list(model.named_parameters())), 137)
        self.assertEqual(len(list(model.named_buffers())), 11)
        self.assertTrue(hasattr(model.backbone, "_max_length"))
        self.assertTrue(hasattr(model.backbone, "max_length"))
        for mod in model.modules():
            plain_tensors = [name for name, val in mod.__dict__.items() if isinstance(val, torch.Tensor)]
            self.assertEqual(
                plain_tensors,
                [],
                msg=f"unexpected unregistered torch.Tensor attrs on {type(mod).__name__}: {plain_tensors}",
            )

    def test_random_init_parity_across_k_and_mutation_batches(self):
        model = _make_seeded_model(seed=3)
        for K in (0, 1, 2, 127, 224, 342, 510, 511, 512):
            for M in (1, 19):
                coords, atom_types, pp, ca, mask, aa_feats = _make_synthetic_env(K, S=512, M=M, seed=1000 + K * 31 + M)
                with torch.no_grad():
                    ref, _ = _ref_siamese_forward(model, [None], atom_types, pp, coords, ca, mask, aa_feats)
                    got, aux = model([None], atom_types, pp, coords, ca, mask, aa_feats)
                self.assertIsNone(aux)
                self.assertEqual(got.shape, ref.shape)
                diff = (got - ref).abs().max().item()
                self.assertLess(diff, 2e-5, msg=f"K={K} M={M} max diff {diff:.3e}")

        # Verify inference_mode(), grad-enabled eval(), and precomputed feats tensor at K=224.
        coords, atom_types, pp, ca, mask, aa_feats = _make_synthetic_env(224, S=512, M=3, seed=777)
        with torch.no_grad():
            ref, _ = _ref_siamese_forward(model, [None], atom_types, pp, coords, ca, mask, aa_feats)
        with torch.inference_mode():
            got_im, _ = model([None], atom_types, pp, coords, ca, mask, aa_feats)
        self.assertLess((got_im - ref).abs().max().item(), 2e-5)

        with torch.enable_grad():
            got_ge, _ = model([None], atom_types, pp, coords, ca, mask, aa_feats)
        self.assertLess((got_ge - ref).abs().max().item(), 2e-5)

        gen = torch.Generator().manual_seed(888)
        pre_feats = torch.zeros(1, 512, 128)
        pre_feats[0, :224] = torch.randn((224, 128), generator=gen)
        with torch.no_grad():
            ref_pre, _ = _ref_siamese_forward(model, pre_feats, atom_types, pp, coords, ca, mask, aa_feats)
            got_pre, _ = model(pre_feats, atom_types, pp, coords, ca, mask, aa_feats)
        self.assertLess((got_pre - ref_pre).abs().max().item(), 2e-5)

    def test_origin_zero_coordinates_and_dt_boundary_parity(self):
        model = _make_seeded_model(seed=4)

        # Case 1: CA and active atoms at exact (0, 0, 0) plus exact dt boundary radii.
        radii = [0.0, 0.0, 1.5, 2.1999, 2.2, 2.2001, 4.4999, 4.5, 4.5001, 7.9999, 8.0, 8.0001]
        coords, atom_types, pp, ca, mask, aa_feats = _make_synthetic_env(40, S=512, M=2, seed=401, center=0.0, spread=3.5)
        ca.zero_()
        for i, r in enumerate(radii):
            coords[0, i] = torch.tensor([r, 0.0, 0.0])
        coords[0, 20].zero_()
        with torch.no_grad():
            ref, _ = _ref_siamese_forward(model, [None], atom_types, pp, coords, ca, mask, aa_feats)
            got, _ = model([None], atom_types, pp, coords, ca, mask, aa_feats)
        self.assertLess((got - ref).abs().max().item(), 2e-5)

        # Case 2: All active atoms strictly inside 2.0 A of (0, 0, 0).
        coords2, atom_types2, pp2, ca2, mask2, aa_feats2 = _make_synthetic_env(64, S=512, M=2, seed=402, center=0.0, spread=0.5)
        ca2.zero_()
        coords2[0, :64].clamp_(-1.1, 1.1)
        with torch.no_grad():
            ref2, _ = _ref_siamese_forward(model, [None], atom_types2, pp2, coords2, ca2, mask2, aa_feats2)
            got2, _ = model([None], atom_types2, pp2, coords2, ca2, mask2, aa_feats2)
        self.assertLess((got2 - ref2).abs().max().item(), 2e-5)

        # Case 3: High-offset (~85 A) sphere with pairs bracketing 8.0 A within 0.005 A (catches torch.cdist drift).
        coords3, atom_types3, pp3, ca3, mask3, aa_feats3 = _make_synthetic_env(160, S=512, M=2, seed=403, center=85.0, spread=3.5)
        ca3.fill_(85.0)
        coords3[0, 0] = torch.tensor([85.0, 85.0, 85.0])
        coords3[0, 1] = torch.tensor([85.0 + 7.995, 85.0, 85.0])
        coords3[0, 2] = torch.tensor([85.0 + 8.005, 85.0, 85.0])
        coords3[0, 3] = torch.tensor([85.0 + 4.495, 85.0, 85.0])
        coords3[0, 4] = torch.tensor([85.0 + 4.505, 85.0, 85.0])
        with torch.no_grad():
            ref3, _ = _ref_siamese_forward(model, [None], atom_types3, pp3, coords3, ca3, mask3, aa_feats3)
            got3, _ = model([None], atom_types3, pp3, coords3, ca3, mask3, aa_feats3)
        self.assertLess((got3 - ref3).abs().max().item(), 2e-5)

    def test_direct_backbone_forward_shape_and_value_parity(self):
        model = _make_seeded_model(seed=5)
        for K in (0, 1, 224, 511, 512):
            coords, atom_types, pp, ca, mask, _ = _make_synthetic_env(K, S=512, M=1, seed=500 + K)
            with torch.no_grad():
                ref_x, ref_aa = _ref_backbone_forward(model.backbone, [None], atom_types, pp, coords, ca, mask)
                got_x, got_aa = model.backbone([None], atom_types, pp, coords, ca, mask)
            self.assertEqual(got_x.shape, (1, 513, 128))
            self.assertEqual(got_aa.shape, (1, 20))
            self.assertLess((got_x - ref_x).abs().max().item(), 2e-5, msg=f"backbone feats K={K}")
            self.assertLess((got_aa - ref_aa).abs().max().item(), 2e-5, msg=f"backbone pred_aa K={K}")

    def test_fallbacks_dirty_padding_non_prefix_mask_batch_dtype_flags_and_autograd(self):
        import copy

        model = _make_seeded_model(seed=6)
        base_c, base_at, base_pp, base_ca, base_m, base_aa = _make_synthetic_env(64, S=96, M=2, seed=601)

        def assert_matches_ref(m, feats, at, pp, c, ca, mask, aa, tol=2e-5, label=""):
            with torch.no_grad():
                ref, _ = _ref_siamese_forward(m, feats, at, pp, c, ca, mask, aa)
                got, _ = m(feats, at, pp, c, ca, mask, aa)
            if torch.isnan(ref).any():
                self.assertTrue(torch.isnan(got).all(), msg=f"{label}: expected NaN propagation")
            else:
                self.assertLess((got - ref).abs().max().item(), tol, msg=f"{label}: max diff")

        # Dirty trailing padded slots in coords, atom_types, pp, and precomputed feats.
        dirty_c = base_c.clone()
        dirty_c[0, 90, 0] = 3.5
        assert_matches_ref(model, [None], base_at, base_pp, dirty_c, base_ca, base_m, base_aa, label="dirty_coords")

        dirty_at = base_at.clone()
        dirty_at[0, 91] = 2
        assert_matches_ref(model, [None], dirty_at, base_pp, base_c, base_ca, base_m, base_aa, label="dirty_atom_types")

        dirty_pp = base_pp.clone()
        dirty_pp[0, 92, 0] = 0.7
        assert_matches_ref(model, [None], base_at, dirty_pp, base_c, base_ca, base_m, base_aa, label="dirty_pp")

        dirty_feats = torch.zeros(1, 96, 128)
        dirty_feats[0, :64] = torch.randn(64, 128)
        dirty_feats[0, 93, 0] = 1.0
        assert_matches_ref(model, dirty_feats, base_at, base_pp, base_c, base_ca, base_m, base_aa, label="dirty_feats")

        # Non-prefix mask with hole, fractional mask value, and non-contiguous strided mask.
        hole_m = base_m.clone()
        hole_m[0, 10] = 0.0
        hole_m[0, 11] = 1.0
        assert_matches_ref(model, [None], base_at, base_pp, base_c, base_ca, hole_m, base_aa, label="hole_mask")

        frac_m = base_m.clone()
        frac_m[0, 5] = 0.5
        assert_matches_ref(model, [None], base_at, base_pp, base_c, base_ca, frac_m, base_aa, label="frac_mask")

        wide_m = torch.zeros(1, 192)
        wide_m[0, :128:2] = 1.0
        strided_m = wide_m[:, ::2]
        self.assertFalse(strided_m.is_contiguous())
        assert_matches_ref(model, [None], base_at, base_pp, base_c, base_ca, strided_m, base_aa, label="strided_mask")

        # B = 2 batch fallback.
        b2_c = base_c.repeat(2, 1, 1)
        b2_at = base_at.repeat(2, 1)
        b2_pp = base_pp.repeat(2, 1, 1)
        b2_ca = base_ca.repeat(2, 1)
        b2_m = base_m.repeat(2, 1)
        b2_aa = base_aa.repeat(2, 1)
        assert_matches_ref(model, [None], b2_at, b2_pp, b2_c, b2_ca, b2_m, b2_aa, label="batch2")

        # float64 fallback (stock Backbone.forward raises RuntimeError on torch.where float64 scalar cast).
        m64 = copy.deepcopy(model).double().eval()
        c64, at64, pp64, ca64, m_64, aa64 = _make_synthetic_env(48, S=96, M=2, seed=602, dtype=torch.float64)
        with self.assertRaises(RuntimeError), torch.no_grad():
            _ref_siamese_forward(m64, [None], at64, pp64, c64, ca64, m_64, aa64)
        with self.assertRaises(RuntimeError), torch.no_grad():
            m64([None], at64, pp64, c64, ca64, m_64, aa64)

        # float16 and bfloat16 fallbacks (non-float32 cannot rely on -FLT_MAX absorption).
        m16 = copy.deepcopy(model).half().eval()
        c16, at16, pp16, ca16, m_16, aa16 = _make_synthetic_env(48, S=96, M=2, seed=604, dtype=torch.float16)
        assert_matches_ref(m16, [None], at16, pp16, c16, ca16, m_16, aa16, tol=5e-3, label="float16")

        mbf16 = copy.deepcopy(model).bfloat16().eval()
        cbf16, atbf16, ppbf16, cabf16, m_bf16, aabf16 = _make_synthetic_env(48, S=96, M=2, seed=605, dtype=torch.bfloat16)
        assert_matches_ref(mbf16, [None], atbf16, ppbf16, cbf16, cabf16, m_bf16, aabf16, tol=5e-3, label="bfloat16")

        # Non-finite coordinates fallback.
        nan_c = base_c.clone()
        nan_c[0, 3, 1] = float("nan")
        assert_matches_ref(model, [None], base_at, base_pp, nan_c, base_ca, base_m, base_aa, label="nan_coords")

        # Divergent per-layer rbf_mu fallback.
        m_rbf = copy.deepcopy(model).eval()
        m_rbf.backbone.layers[2].rbf_mu.add_(0.25)
        assert_matches_ref(m_rbf, [None], base_at, base_pp, base_c, base_ca, base_m, base_aa, label="divergent_rbf")

        # mask_closest_atom = True fallback.
        m_mca = copy.deepcopy(model).eval()
        m_mca.backbone.mask_closest_atom = True
        assert_matches_ref(m_mca, [None], base_at, base_pp, base_c, base_ca, base_m, base_aa, label="mask_closest_atom")

        # dt[0] <= 0 fallback.
        m_dt = copy.deepcopy(model).eval()
        m_dt.backbone.dt = [0.0, 4.5, 2.2]
        assert_matches_ref(m_dt, [None], base_at, base_pp, base_c, base_ca, base_m, base_aa, label="dt0_zero")

        # Autograd parity in model.train() (M = 4 for BatchNorm1d) and model.eval() with coords.requires_grad_(True).
        tc, tat, tpp, tca, tm, taa = _make_synthetic_env(32, S=48, M=4, seed=603)
        m_tr = copy.deepcopy(model).train()
        m_tr.zero_grad()
        ref_tr, _ = _ref_siamese_forward(m_tr, [None], tat, tpp, tc, tca, tm, taa)
        ref_tr.sum().backward()
        ref_w_grad = m_tr.backbone.layers[0].attn0.qkv.weight.grad.detach().clone()

        m_tr2 = copy.deepcopy(model).train()
        m_tr2.zero_grad()
        got_tr, _ = m_tr2([None], tat, tpp, tc, tca, tm, taa)
        got_tr.sum().backward()
        got_w_grad = m_tr2.backbone.layers[0].attn0.qkv.weight.grad.detach().clone()
        self.assertLess((got_tr - ref_tr).abs().max().item(), 2e-5)
        self.assertLess((got_w_grad - ref_w_grad).abs().max().item(), 1e-3)

        m_ev = copy.deepcopy(model).eval()
        c_req_ref = tc.detach().clone().requires_grad_(True)
        c_req_got = tc.detach().clone().requires_grad_(True)
        ref_ev, _ = _ref_siamese_forward(m_ev, [None], tat, tpp, c_req_ref, tca, tm, taa)
        ref_ev.sum().backward()
        m_ev.zero_grad()
        got_ev, _ = m_ev([None], tat, tpp, c_req_got, tca, tm, taa)
        got_ev.sum().backward()
        self.assertLess((got_ev - ref_ev).abs().max().item(), 2e-5)
        self.assertLess((c_req_got.grad - c_req_ref.grad).abs().max().item(), 1e-3)

    def test_eval_enable_grad_all_parameter_grads_match_stock_with_padding(self):
        import copy

        K, S, M = 24, 40, 2
        pad_p = S - K
        self.assertGreaterEqual(pad_p, 4)

        coords, atom_types, pp, ca, mask, aa_feats = _make_synthetic_env(K, S=S, M=M, seed=808)
        self.assertFalse(coords.requires_grad)
        self.assertFalse(pp.requires_grad)
        self.assertFalse(ca.requires_grad)
        self.assertFalse(mask.requires_grad)

        ref_model = _make_seeded_model(seed=8)
        got_model = copy.deepcopy(ref_model).eval()
        self.assertFalse(ref_model.training)
        self.assertFalse(got_model.training)

        w_out = torch.tensor([1.0, -0.7], dtype=torch.float32)
        with torch.enable_grad():
            ref_model.zero_grad(set_to_none=True)
            ref_out, _ = _ref_siamese_forward(ref_model, [None], atom_types, pp, coords, ca, mask, aa_feats)
            (ref_out * w_out).sum().backward()

            got_model.zero_grad(set_to_none=True)
            got_out, _ = got_model([None], atom_types, pp, coords, ca, mask, aa_feats)
            (got_out * w_out).sum().backward()

        self.assertLess((got_out - ref_out).abs().max().item(), 2e-5)
        checked_grads = 0
        for (name, ref_param), (got_name, got_param) in zip(
            ref_model.named_parameters(), got_model.named_parameters()
        ):
            self.assertEqual(got_name, name)
            if ref_param.grad is None:
                self.assertIsNone(got_param.grad, msg=f"{name}: expected None grad")
            else:
                self.assertIsNotNone(got_param.grad, msg=f"{name}: missing grad")
                diff = (got_param.grad - ref_param.grad).abs().max().item()
                self.assertLess(diff, 1e-4, msg=f"{name}: max grad diff {diff:.3e}")
                checked_grads += 1
        self.assertGreater(checked_grads, 100)

        # Direct Backbone.forward under eval() + torch.enable_grad() with pad_p >= 4.
        ref_bb = copy.deepcopy(ref_model.backbone).eval()
        got_bb = copy.deepcopy(ref_model.backbone).eval()
        gen = torch.Generator().manual_seed(809)
        w_x = torch.randn((1, S + 1, 128), generator=gen, dtype=torch.float32)
        w_aa = torch.randn((1, 20), generator=gen, dtype=torch.float32)
        with torch.enable_grad():
            ref_bb.zero_grad(set_to_none=True)
            ref_x, ref_aa = _ref_backbone_forward(ref_bb, [None], atom_types, pp, coords, ca, mask)
            ((ref_x * w_x).sum() + (ref_aa * w_aa).sum()).backward()

            got_bb.zero_grad(set_to_none=True)
            got_x, got_aa = got_bb([None], atom_types, pp, coords, ca, mask)
            ((got_x * w_x).sum() + (got_aa * w_aa).sum()).backward()

        self.assertLess((got_x - ref_x).abs().max().item(), 2e-5)
        self.assertLess((got_aa - ref_aa).abs().max().item(), 2e-5)
        for (name, ref_param), (got_name, got_param) in zip(
            ref_bb.named_parameters(), got_bb.named_parameters()
        ):
            self.assertEqual(got_name, name)
            self.assertIsNotNone(ref_param.grad, msg=f"ref backbone {name}: expected grad")
            self.assertIsNotNone(got_param.grad, msg=f"backbone {name}: missing grad")
            diff = (got_param.grad - ref_param.grad).abs().max().item()
            self.assertLess(diff, 1e-4, msg=f"backbone {name}: max grad diff {diff:.3e}")

    def test_concurrent_thread_safety_on_shared_model(self):
        model = _make_seeded_model(seed=7)
        cases = []
        for idx, (K, S, M) in enumerate(((224, 512, 1), (342, 512, 19), (0, 512, 1), (64, 128, 2))):
            env = _make_synthetic_env(K, S=S, M=M, seed=700 + idx)
            with torch.no_grad():
                ref, _ = _ref_siamese_forward(model, [None], env[1], env[2], env[0], env[3], env[4], env[5])
            cases.append((env, ref))

        orig_max_length = getattr(model.backbone, "_max_length", None)

        def worker(task_idx):
            env, ref = cases[task_idx % len(cases)]
            with torch.no_grad():
                got, _ = model([None], env[1], env[2], env[0], env[3], env[4], env[5])
            return (got - ref).abs().max().item()

        with ThreadPoolExecutor(max_workers=4) as pool:
            diffs = list(pool.map(worker, range(32)))

        self.assertEqual(getattr(model.backbone, "_max_length", None), orig_max_length)
        self.assertLess(max(diffs), 2e-5)


@unittest.skipUnless(
    REQUIRE_WEIGHTS or (torch is not None and os.path.exists(STABILITY_ORACLE_WEIGHTS)),
    "needs torch and the StabilityOracle weights",
)
class StabilityOracleCheckpointTrimParityTest(unittest.TestCase):
    PUBLISHED_2OCJ = (
        "Q104H", "T123A", "F134L", "A129S", "T150P", "D148E", "H168R",
        "Q165K", "R175H", "L206S", "I195T", "M237I", "D228E", "R249S",
    )

    def test_2ocj_checkpoint_parity_original_and_origin_shifted(self):
        from tools.model_server_app.routers.stabilityoracle import (
            StabilityOracleArgs,
            featurize_pdb_for_stability_oracle,
        )
        from tools.model_server_app.stability_oracle_model import SiameseGraphormer

        model = SiameseGraphormer(StabilityOracleArgs()).eval()
        ckpt = torch.load(STABILITY_ORACLE_WEIGHTS, map_location="cpu", weights_only=True)
        model.load_state_dict({k.replace("module.", ""): v for k, v in ckpt.items()}, strict=True)

        with open(os.path.join(EXAMPLES, "2OCJ.pdb"), encoding="utf-8") as fh:
            pdb = fh.read()

        for mutation in self.PUBLISHED_2OCJ:
            coords, atom_types, pp, ca, mask, aa_feats, _ = featurize_pdb_for_stability_oracle(
                pdb, int(mutation[1:-1]), mutation[0], mutation[-1], chain="A"
            )
            K = int(mask.sum().item())
            regimes = [("orig", coords, ca)]

            ca_shifted_coords = coords.clone()
            ca_shifted_coords[0, :K] = ca_shifted_coords[0, :K] - ca[0]
            regimes.append(("shift_ca_origin", ca_shifted_coords, torch.zeros_like(ca)))

            atom0 = coords[0, 0].clone()
            atom0_shifted_coords = coords.clone()
            atom0_shifted_coords[0, :K] = atom0_shifted_coords[0, :K] - atom0
            atom0_shifted_ca = ca - atom0.unsqueeze(0)
            regimes.append(("shift_atom0_origin", atom0_shifted_coords, atom0_shifted_ca))

            for label, c_reg, ca_reg in regimes:
                with torch.no_grad():
                    ref, _ = _ref_siamese_forward(model, [None], atom_types, pp, c_reg, ca_reg, mask, aa_feats)
                    got, _ = model([None], atom_types, pp, c_reg, ca_reg, mask, aa_feats)
                ddg_ref = -float(ref.item()) / 2.0
                ddg_got = -float(got.item()) / 2.0
                self.assertLess(
                    abs(ddg_got - ddg_ref),
                    2e-5,
                    msg=f"{mutation} ({label}): ref={ddg_ref:.7f} got={ddg_got:.7f}",
                )
                self.assertEqual(
                    round(ddg_got, 4),
                    round(ddg_ref, 4),
                    msg=f"{mutation} ({label}): round4 diff ref={ddg_ref:.7f} got={ddg_got:.7f}",
                )


if __name__ == "__main__":
    unittest.main()
