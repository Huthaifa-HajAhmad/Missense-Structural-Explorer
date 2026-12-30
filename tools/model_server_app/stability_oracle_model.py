# Stability Oracle: SiameseGraphormer architecture
# Diaz et al., Nature Communications 2024

from functools import partial

import torch, random, scipy, math
import torch.nn as nn
import torch.nn.functional as F
import pandas as pd
import numpy as np


class LayerScale(nn.Module):
    def __init__(self, dim: int, init_values: float = 1e-5, inplace: bool = False):
        super().__init__()
        self.inplace = inplace
        self.gamma = nn.Parameter(init_values * torch.ones(dim))

    def forward(self, x):
        return x.mul_(self.gamma) if self.inplace else x * self.gamma


def drop_path(x, drop_prob: float = 0.0, training: bool = False, scale_by_keep: bool = True):
    if drop_prob == 0.0 or not training:
        return x
    keep_prob = 1.0 - drop_prob
    shape = (x.shape[0],) + (1,) * (x.ndim - 1)
    random_tensor = x.new_empty(shape).bernoulli_(keep_prob)
    if keep_prob > 0.0 and scale_by_keep:
        random_tensor.div_(keep_prob)
    return x * random_tensor


class DropPath(nn.Module):
    def __init__(self, drop_prob: float = 0.0, scale_by_keep: bool = True):
        super().__init__()
        self.drop_prob = drop_prob
        self.scale_by_keep = scale_by_keep

    def forward(self, x):
        return drop_path(x, self.drop_prob, self.training, self.scale_by_keep)



_NUM_ATOM_TYPES = 9
_element_mapping = lambda x: {
    "H": 0,
    "C": 1,
    "N": 2,
    "O": 3,
    "F": 4,
    "S": 5,
    "P": 6,
    "F": 7,
    "Cl": 7,
    "CL": 7,
    "Br": 7,
    "BR": 7,
    "I": 7,
}.get(x, 8)
_amino_acids = lambda x: {
    "ALA": 0,
    "ARG": 1,
    "ASN": 2,
    "ASP": 3,
    "CYS": 4,
    "GLU": 5,
    "GLN": 6,
    "GLY": 7,
    "HIS": 8,
    "ILE": 9,
    "LEU": 10,
    "LYS": 11,
    "MET": 12,
    "PHE": 13,
    "PRO": 14,
    "SER": 15,
    "THR": 16,
    "TRP": 17,
    "TYR": 18,
    "VAL": 19,
}.get(x, 20)


class BottleneckAdapter(nn.Module):
    def __init__(
        self,
        in_features,
        hidden_features=None,
        act_layer=nn.GELU,
    ):
        super().__init__()
        self.fc1 = nn.Linear(in_features, hidden_features)
        self.act = act_layer()
        self.fc2 = nn.Linear(hidden_features, in_features)

    def forward(self, x):
        x = self.fc1(x)
        x = self.act(x)
        x = self.fc2(x)
        return x


class Mlp(nn.Module):
    def __init__(
        self,
        in_features,
        hidden_features=None,
        out_features=None,
        act_layer=nn.GELU,
        norm_layer=None,
        bias=True,
        drop=0.0,
        use_conv=False,
    ):
        super().__init__()
        out_features = out_features or in_features
        hidden_features = hidden_features or in_features
        bias = [True, True]
        linear_layer = partial(nn.Conv2d, kernel_size=1) if use_conv else nn.Linear

        self.fc1 = linear_layer(in_features, hidden_features, bias=bias)
        self.fc2 = linear_layer(hidden_features, out_features, bias=bias)
        self.act = act_layer()

    def forward(self, x):
        x = self.fc1(x)
        x = self.act(x)
        x = self.fc2(x)
        return x


class Attention(nn.Module):
    def __init__(
        self,
        dim,
        num_heads=8,
        qkv_bias=False,
        attn_drop=0.0,
        proj_drop=0.0,
        talk_head=False,
        use_attention_pool=False,
    ):
        super().__init__()
        assert dim % num_heads == 0, "dim should be divisible by num_heads"

        self.num_heads = num_heads
        head_dim = dim // num_heads
        self.scale = head_dim**-0.5
        self.talk_head = talk_head

        self.qkv = nn.Linear(dim, dim * 3, bias=qkv_bias)
        self.attn_drop = nn.Dropout(attn_drop)
        self.proj = nn.Linear(dim, dim)
        self.proj_drop = nn.Dropout(proj_drop)
        if self.talk_head:
            self.proj_pre = nn.Linear(num_heads, num_heads, bias=False)
            self.proj_post = nn.Linear(num_heads, num_heads, bias=False)

    def forward(self, x, attn_mask=None, attn_bias=None, attn_pool_mask=None):
        B, N, C = x.shape
        qkv = (
            self.qkv(x)
            .reshape(B, N, 3, self.num_heads, C // self.num_heads)
            .permute(2, 0, 3, 1, 4)
        )
        q, k, v = qkv.unbind(0)
        attn = (q @ k.transpose(-2, -1)) * self.scale

        if attn_mask is not None:
            attn += attn_mask.unsqueeze(dim=1)
        if attn_bias is not None:
            attn += attn_bias
        if self.talk_head:
            attn = self.proj_pre(attn.permute(0, 2, 3, 1)).permute(0, 3, 1, 2)

        attn = attn.softmax(dim=-1)

        if attn_pool_mask is not None:
            attn *= attn_pool_mask.unsqueeze(dim=2)

        if self.talk_head:
            attn = self.proj_post(attn.permute(0, 2, 3, 1)).permute(0, 3, 1, 2)

        attn = self.attn_drop(attn)

        x = (attn @ v).transpose(1, 2).reshape(B, N, C)
        x = self.proj(x)
        x = self.proj_drop(x)

        return x


class Transformer(nn.Module):
    def __init__(
        self,
        dim,
        num_heads,
        mlp_ratio=4.0,
        qkv_bias=False,
        drop=0.0,
        attn_drop=0.0,
        init_values=None,
        drop_path=0.0,
        act_layer=nn.GELU,
        norm_layer=nn.LayerNorm,
        talk_head=False,
        num_rbf=16,
        use_attention_pool=False,
        use_attn_bias=True,
        select_thres=128,
        num_dist_mask=1,
        args=None,
    ):
        super().__init__()

        self.args = args
        self.num_dist_mask = num_dist_mask
        self.use_attention_pool = use_attention_pool

        self.norm0 = norm_layer(dim)
        self.attn0 = Attention(
            dim,
            num_heads=num_heads,
            qkv_bias=qkv_bias,
            attn_drop=attn_drop,
            proj_drop=drop,
            talk_head=talk_head,
        )
        self.ls0 = (
            LayerScale(dim, init_values=init_values) if init_values else nn.Identity()
        )
        self.drop_path0 = DropPath(drop_path) if drop_path > 0.0 else nn.Identity()

        self.norm1 = norm_layer(dim)
        self.attn = Attention(
            dim,
            num_heads=num_heads,
            qkv_bias=qkv_bias,
            attn_drop=attn_drop,
            proj_drop=drop,
            talk_head=talk_head,
        )
        self.ls1 = (
            LayerScale(dim, init_values=init_values) if init_values else nn.Identity()
        )
        self.drop_path1 = DropPath(drop_path) if drop_path > 0.0 else nn.Identity()

        self.norm2 = norm_layer(dim)
        self.mlp = Mlp(
            in_features=dim,
            hidden_features=int(dim * mlp_ratio),
            act_layer=act_layer,
            drop=drop,
        )
        self.ls2 = (
            LayerScale(dim, init_values=init_values) if init_values else nn.Identity()
        )
        self.drop_path2 = DropPath(drop_path) if drop_path > 0.0 else nn.Identity()

        self.use_attn_bias = use_attn_bias
        self.num_rbf = num_rbf

        if self.use_attn_bias:
            self.distance_encoder = nn.Sequential(
                norm_layer(self.num_rbf * 2),
                nn.Linear(self.num_rbf * 2, num_heads),
                act_layer(),
            )
            rbf_mu = torch.linspace(0, 20, self.num_rbf).view(1, 1, 1, -1)
            rbf_sigma = (torch.ones(self.num_rbf) * 20.0 / self.num_rbf).view(
                1, 1, 1, -1
            )
            self.register_buffer("rbf_mu", rbf_mu)
            self.register_buffer("rbf_sigma", rbf_sigma)
            self.edge_type_emb = nn.Embedding(4, self.num_rbf)
            if "fix_edge_type" in self.args.debug:
                self.edge_type_emb = nn.Embedding(_NUM_ATOM_TYPES**2 + 1, self.num_rbf)

    def forward(
        self,
        x=None,
        attn_mask=None,
        attn_bias=None,
        edge_type=None,
        local_mask=None,
        attn_gate=None,
        edge_feat=None,
        rbf_feat=None,
    ):
        if self.use_attn_bias:
            device = attn_bias.get_device()
            if device < 0:
                device = "cpu"
            if rbf_feat is None:
                rbf_feat = torch.exp(
                    -(((attn_bias.unsqueeze(-1) - self.rbf_mu) / self.rbf_sigma) ** 2)
                )
            attn_bias_feat = torch.cat(
                (rbf_feat, self.edge_type_emb(edge_type)), dim=-1
            )
            attn_bias = self.distance_encoder(attn_bias_feat).permute(0, 3, 1, 2)
            if edge_feat is not None:
                attn_bias += edge_feat

        else:
            attn_bias = None
        if self.num_dist_mask == 0:
            first_attn_mask = attn_mask
            second_attn_mask = attn_mask
        elif self.num_dist_mask == 1:
            first_attn_mask = attn_mask + local_mask
            second_attn_mask = attn_mask
        else:
            first_attn_mask = attn_mask + local_mask
            second_attn_mask = attn_mask + local_mask
        if self.use_attention_pool:
            x = x + self.drop_path0(
                self.ls0(
                    self.attn_pool0(x)
                    * self.attn0(
                        self.norm0(x),
                        attn_mask=first_attn_mask,
                        attn_bias=attn_bias,
                    )
                )
            )
            x = x + self.drop_path1(
                self.ls1(
                    self.attn_pool1(x)
                    * self.attn(
                        self.norm1(x), attn_mask=second_attn_mask, attn_bias=attn_bias
                    )
                )
            )
        else:
            x = x + self.drop_path0(
                self.ls0(
                    self.attn0(
                        self.norm0(x),
                        attn_mask=first_attn_mask,
                        attn_bias=attn_bias,
                    )
                )
            )

            x = x + self.drop_path1(
                self.ls1(
                    self.attn(
                        self.norm1(x), attn_mask=second_attn_mask, attn_bias=attn_bias
                    )
                )
            )
        x = x + self.drop_path2(self.ls2(self.mlp(self.norm2(x))))
        return x


class Backbone(nn.Module):
    def __init__(
        self,
        num_rbf=4,
        embedding_size=128,
        depth=8,
        _DEFAULT_V_DIM=(128, 10),
        norm_layer=nn.LayerNorm,
        drop_rate=0.0,
        head_drop_rate=0.0,
        atom_drop_rate=0.0,
        use_physical_properties=True,
        use_physical_properties_input=True,
        talk_head=False,
        use_attention_pool=False,
        edge_encoding=False,
        mask_closest_atom=False,
        num_dist_mask=1,
        dist_thres=8,
        args=None,
    ):

        super().__init__()
        self.args = args
        self.use_physical_properties = use_physical_properties
        self.mask_closest_atom = mask_closest_atom
        self.use_physical_properties_input = use_physical_properties_input
        self.num_rbf = num_rbf
        self.atom_drop = nn.Dropout(p=atom_drop_rate)

        self.embed_atoms = nn.Embedding(_NUM_ATOM_TYPES, embedding_size)

        if self.use_physical_properties:
            w_indim = embedding_size + 2
        else:
            w_indim = embedding_size

        self.pp_linear = nn.Linear(2, embedding_size)
        self.sasa_cat_embed = nn.Embedding(2, embedding_size)
        self.charge_cat_embed = nn.Embedding(3, embedding_size)

        self.W_v = nn.Sequential(
            norm_layer(w_indim), nn.Linear(w_indim, _DEFAULT_V_DIM[0])
        )
        self.num_heads = max(8, _DEFAULT_V_DIM[0] // 32)

        self.layers = []
        for _ in range(depth):
            if _ == depth - 1:
                use_ap = use_attention_pool
                pool_select = 128
            else:
                use_ap = False
                pool_select = None

            self.layers.append(
                Transformer(
                    dim=_DEFAULT_V_DIM[0],
                    num_heads=self.num_heads,
                    mlp_ratio=2.0,
                    num_rbf=self.num_rbf,
                    num_dist_mask=num_dist_mask,
                    talk_head=talk_head,
                    init_values=1e-3,
                    use_attention_pool=use_ap,
                    drop_path=drop_rate,
                    select_thres=pool_select,
                    args=self.args,
                )
            )
        self.layers = nn.ModuleList(self.layers)

        ns, _ = _DEFAULT_V_DIM

        # self.dense = nn.Sequential(nn.Dropout(p=head_drop_rate), nn.Linear(1 * ns, 24))
        self.dense = nn.Sequential(nn.Dropout(p=head_drop_rate), nn.Linear(1 * ns, 20))

        self.mask_node = nn.Parameter(torch.zeros(w_indim))

        self.drop = nn.Dropout(p=0.0)
        self.mb = 1
        self._max_length = 512
        self.max_length = int(self._max_length + self.mb)
        self.dt = [dist_thres, 4.5, 2.2]
        self.pd = dist_thres
        self.use_pp_loss = False

        self.edge_encoding = edge_encoding
        if self.edge_encoding:
            self.edge_encoding_layer = nn.Sequential(
                nn.Linear(_DEFAULT_V_DIM[0], _DEFAULT_V_DIM[0] // 4),
                Transformer(
                    dim=_DEFAULT_V_DIM[0] // 4,
                    num_heads=self.num_heads,
                    mlp_ratio=2.0,
                    num_dist_mask=num_dist_mask,
                ),
                nn.Linear(self.num_heads, self.num_heads),
            )
        if "node3d" in self.args.debug:
            self.coord_emb = nn.Linear(3, embedding_size)

    def _prepare_fast_inputs(self, feats, atom_types, pp, coords, ca, mask):
        if (
            self.training
            or torch.is_grad_enabled()
            or self.mb != 1
            or self.mask_closest_atom
            or self.edge_encoding
            or not isinstance(self.dt, (list, tuple))
            or len(self.dt) != 3
            or self.dt[0] <= 0
            or len(self.layers) == 0
            or self.mask_node.dtype != torch.float32
        ):
            return None

        device = self.mask_node.device
        layers = self.layers
        layer0 = layers[0]
        if (
            not layer0.use_attn_bias
            or layer0.use_attention_pool
            or layer0.attn0.talk_head
            or layer0.attn.talk_head
            or layer0.rbf_mu.device != device
            or layer0.rbf_sigma.device != device
        ):
            return None
        ref_mu, ref_sigma = layer0.rbf_mu, layer0.rbf_sigma
        for layer in layers[1:]:
            if (
                not layer.use_attn_bias
                or layer.use_attention_pool
                or layer.attn0.talk_head
                or layer.attn.talk_head
                or not torch.equal(layer.rbf_mu, ref_mu)
                or not torch.equal(layer.rbf_sigma, ref_sigma)
            ):
                return None

        if isinstance(feats, torch.Tensor):
            use_raw = False
            if (
                feats.ndim != 3
                or feats.shape[0] != 1
                or feats.dtype != torch.float32
                or feats.requires_grad
                or feats.device != device
                or not bool(torch.isfinite(feats).all().item())
            ):
                return None
            max_len = feats.shape[1]
        elif isinstance(feats, (list, tuple)) and len(feats) > 0 and feats[0] is None:
            use_raw = True
            if not isinstance(atom_types, torch.Tensor) or not isinstance(pp, torch.Tensor):
                return None
            if (
                atom_types.ndim != 2
                or atom_types.shape[0] != 1
                or atom_types.dtype not in (torch.int64, torch.int32, torch.int16, torch.int8, torch.uint8)
                or atom_types.device != device
            ):
                return None
            max_len = atom_types.shape[1]
            if (
                pp.shape != (1, max_len, 2)
                or pp.dtype != torch.float32
                or pp.requires_grad
                or pp.device != device
                or not bool(torch.isfinite(pp).all().item())
            ):
                return None
            if max_len > 0:
                if int(atom_types.min().item()) < 0 or int(atom_types.max().item()) >= _NUM_ATOM_TYPES:
                    return None
        else:
            return None

        if max_len < 1:
            return None
        if not isinstance(coords, torch.Tensor) or not isinstance(ca, torch.Tensor) or not isinstance(mask, torch.Tensor):
            return None
        if (
            coords.shape != (1, max_len, 3)
            or coords.dtype != torch.float32
            or coords.requires_grad
            or coords.device != device
            or ca.shape not in ((1, 3), (1, 1, 3))
            or ca.dtype != torch.float32
            or ca.requires_grad
            or ca.device != device
            or mask.shape != (1, max_len)
            or mask.dtype != torch.float32
            or mask.requires_grad
            or mask.device != device
            or not mask.is_contiguous()
        ):
            return None
        if (
            not bool(torch.isfinite(coords).all().item())
            or not bool(torch.isfinite(ca).all().item())
            or float(coords.abs().max().item()) > 1e15
            or float(ca.abs().max().item()) > 1e15
        ):
            return None

        m1d = mask[0]
        is_one = m1d == 1.0
        is_zero = m1d == 0.0
        if not bool((is_one | is_zero).all().item()):
            return None
        active_k = int(is_one.sum().item())
        if active_k > 0 and not bool(is_one[:active_k].all().item()):
            return None
        if active_k < max_len and not bool(is_zero[active_k:].all().item()):
            return None
        pad_p = max_len - active_k

        if pad_p >= 2:
            if not torch.equal(coords[0, active_k + 1 :, :], coords[0, active_k : active_k + 1, :].expand(pad_p - 1, 3)):
                return None
            if use_raw:
                if not torch.equal(atom_types[0, active_k + 1 :], atom_types[0, active_k : active_k + 1].expand(pad_p - 1)):
                    return None
                if not torch.equal(pp[0, active_k + 1 :, :], pp[0, active_k : active_k + 1, :].expand(pad_p - 1, 2)):
                    return None
            else:
                if not torch.equal(
                    feats[0, active_k + 1 :, :],
                    feats[0, active_k : active_k + 1, :].expand(pad_p - 1, feats.shape[2]),
                ):
                    return None

        return use_raw, active_k, pad_p, max_len

    def _forward_compressed(self, feats, atom_types, pp, coords, ca, prepared, expand_output=False):
        use_raw, active_k, pad_p, _ = prepared
        v_len = 1 + active_k
        s_comp = active_k + 1 if pad_p > 0 else active_k
        l_comp = v_len + (1 if pad_p > 0 else 0)

        if use_raw:
            at_c = atom_types[:, :s_comp]
            pp_c = pp[:, :s_comp, :]
            h_c = self.embed_atoms(at_c)

            charge = pp_c[..., 0]
            charge_cat = torch.zeros_like(charge, dtype=torch.long)
            charge_cat = torch.where(charge > 0.5, 1, charge_cat)
            charge_cat = torch.where(charge < -0.5, -1, charge_cat)
            charge_delta = ((charge - charge_cat - 0.0915) / 0.1319).clamp(-3, 3)
            charge_cat[charge_cat == -1] = 2

            sasa = pp_c[..., 1]
            sasa_neutral = (sasa == 0).long()
            sasa_norm = (sasa / 10).clamp(-3, 3)

            h_c = (
                h_c
                + self.charge_cat_embed(charge_cat)
                + self.sasa_cat_embed(sasa_neutral)
                + self.pp_linear(torch.stack([charge_delta, sasa_norm], dim=-1))
            )
            h_c = self.W_v(torch.cat((h_c, pp_c), dim=-1))
        else:
            h_c = feats[:, :s_comp, :]

        cls_tok = self.W_v(self.mask_node.reshape(1, 1, -1))
        x = torch.cat((cls_tok, h_c), dim=1)

        # Include CLS alpha-carbon at index 0; use direct pairwise subtraction norm (never torch.cdist).
        loc_act = torch.cat((ca.reshape(1, 3), coords[0, :active_k, :]), dim=0)
        u_idx, v_idx = torch.triu_indices(v_len, v_len, offset=0, device=loc_act.device)
        dist_triu = (loc_act[v_idx] - loc_act[u_idx]).norm(dim=-1)

        dt0, dt1, dt2 = self.dt[0], self.dt[1], self.dt[2]
        l_neg = torch.finfo(loc_act.dtype).min
        edge_type_triu = torch.zeros_like(dist_triu, dtype=torch.long)
        edge_type_triu[dist_triu < dt0] = 1
        edge_type_triu[dist_triu < dt1] = 2
        edge_type_triu[dist_triu < dt2] = 3

        mu_1d = self.layers[0].rbf_mu.reshape(1, -1)
        sigma_1d = self.layers[0].rbf_sigma.reshape(1, -1)
        rbf_triu = torch.exp(-(((dist_triu.unsqueeze(-1) - mu_1d) / sigma_1d) ** 2))

        local_triu = torch.where(dist_triu < dt0, 0.0, l_neg).to(dtype=loc_act.dtype)
        local_act_4d = loc_act.new_empty((1, 1, v_len, v_len))
        local_act_4d[0, 0, u_idx, v_idx] = local_triu
        local_act_4d[0, 0, v_idx, u_idx] = local_triu

        if pad_p > 0:
            c_pad = coords[0, active_k, :]
            pad_dist_act = (loc_act - c_pad.unsqueeze(0)).norm(dim=-1)
            near_idx = torch.nonzero(pad_dist_act < dt0, as_tuple=False).squeeze(-1)
            count_near = int(near_idx.numel())
            denom_local = float(count_near + pad_p)
            denom_all = float(v_len + pad_p)
            pad_weight = float(pad_p)
        else:
            near_idx = None
            count_near = 0
            denom_local = 1.0
            denom_all = float(v_len)
            pad_weight = 0.0

        num_heads = self.num_heads
        hidden = x.shape[-1]
        head_dim = hidden // num_heads
        use_out_add = not torch.is_grad_enabled()
        if use_out_add:
            ab_4d = loc_act.new_empty((1, num_heads, v_len, v_len))
            ab_masked = loc_act.new_empty((1, num_heads, v_len, v_len))
        else:
            ab_4d = None
            ab_masked = None

        for layer in self.layers:
            ab_feat_triu = torch.cat((rbf_triu, layer.edge_type_emb(edge_type_triu)), dim=-1)
            ab_triu = layer.distance_encoder(ab_feat_triu).transpose(0, 1).contiguous()
            use_local0 = layer.num_dist_mask >= 1
            use_local1 = layer.num_dist_mask >= 2
            if use_out_add:
                ab_4d[0, :, u_idx, v_idx] = ab_triu
                ab_4d[0, :, v_idx, u_idx] = ab_triu
                cur_ab = ab_4d
                if use_local0 or use_local1:
                    torch.add(ab_4d, local_act_4d, out=ab_masked)
                    cur_ab_masked = ab_masked
                else:
                    cur_ab_masked = cur_ab
            else:
                cur_ab = loc_act.new_empty((1, num_heads, v_len, v_len))
                cur_ab[0, :, u_idx, v_idx] = ab_triu
                cur_ab[0, :, v_idx, u_idx] = ab_triu
                cur_ab_masked = cur_ab + local_act_4d if (use_local0 or use_local1) else cur_ab

            for attn_mod, norm_mod, ls_mod, use_local in (
                (layer.attn0, layer.norm0, layer.ls0, use_local0),
                (layer.attn, layer.norm1, layer.ls1, use_local1),
            ):
                u = norm_mod(x)
                qkv = attn_mod.qkv(u).reshape(1, l_comp, 3, num_heads, head_dim)
                q_act = qkv[:, :v_len, 0].transpose(1, 2)
                k_act = qkv[:, :v_len, 1].transpose(1, 2)
                v_act = qkv[:, :v_len, 2].transpose(1, 2)
                out_act = F.scaled_dot_product_attention(
                    q_act,
                    k_act,
                    v_act,
                    attn_mask=cur_ab_masked if use_local else cur_ab,
                    dropout_p=0.0,
                    scale=attn_mod.scale,
                )
                if pad_p > 0:
                    v_pad = qkv[:, v_len:, 2].transpose(1, 2)
                    if use_local:
                        if count_near == 0:
                            out_pad = (pad_weight * v_pad) / denom_local
                        elif count_near == v_len:
                            out_pad = (v_act.sum(dim=2, keepdim=True) + pad_weight * v_pad) / denom_local
                        else:
                            out_pad = (
                                v_act.index_select(2, near_idx).sum(dim=2, keepdim=True) + pad_weight * v_pad
                            ) / denom_local
                    else:
                        out_pad = (v_act.sum(dim=2, keepdim=True) + pad_weight * v_pad) / denom_all
                    out_all = torch.cat((out_act, out_pad), dim=2).transpose(1, 2).reshape(1, l_comp, hidden)
                else:
                    out_all = out_act.transpose(1, 2).reshape(1, v_len, hidden)
                x = x + ls_mod(attn_mod.proj(out_all))

            x = x + layer.ls2(layer.mlp(layer.norm2(x)))

        if not expand_output:
            return x, active_k, pad_p

        head_mask = dist_triu[:v_len] < self.pd
        h_pool = (x[:, :v_len, :] * head_mask[None, :, None]).sum(dim=1, keepdim=True) / head_mask.sum()
        pred_aa = self.dense(self.drop(h_pool))[:, 0, :]
        if pad_p > 0:
            x_full = torch.cat((x[:, :v_len, :], x[:, v_len:, :].expand(1, pad_p, hidden)), dim=1)
        else:
            x_full = x
        return x_full, pred_aa

    def _forward_stock(self, feats, atom_types, pp, coords, ca, mask, return_idx=[3]):
        if feats[0] == None:
            feats = self.embed_atoms(atom_types)

            charge = pp[..., 0]
            charge_cat = torch.zeros_like(charge, dtype=torch.long)  # convert to categorical
            charge_cat = torch.where(charge > 0.5, 1, charge_cat)
            charge_cat = torch.where(charge < -0.5, -1, charge_cat)
            charge_delta = charge - charge_cat
            charge_delta = ((charge_delta - 0.0915) / 0.1319).clamp(-3, 3)
            charge_cat[charge_cat == -1] = 2  # categorial input need to be [0, 1, 2] not [-1, 0, 1]

            # Charge is mostly 0, rest is one-sided gaussian
            sasa = pp[..., 1]
            sasa_neutral = (sasa == 0).long()
            sasa_norm = (sasa / 10).clamp(-3, 3)

            feats = feats + self.charge_cat_embed(charge_cat) + self.sasa_cat_embed(sasa_neutral) +\
                self.pp_linear(torch.stack([charge_delta, sasa_norm], dim=-1))

            feats = torch.cat((feats, pp), dim=-1)
            feats = self.W_v(feats)

        batchsize = feats.shape[0]
        max_len = feats.shape[1]
        full_len = int(max_len + self.mb)
        h_V = feats

        if self.mask_closest_atom:
            d = torch.norm(ca.unsqueeze(dim=1) - coords, dim=-1)
            mask = torch.where(d < 4.5, 0, mask)

        mask_node = self.mask_node.reshape(1, 1, -1).repeat(batchsize, self.mb, 1)
        input_data = h_V.reshape(batchsize, max_len, -1)

        input_data = torch.cat((self.W_v(mask_node), input_data), dim=1)

        l_neg = torch.finfo(h_V.dtype).min
        our_mask = mask.reshape(-1, max_len)
        our_mask = torch.cat([our_mask.new_ones(batchsize, self.mb), our_mask], dim=1)
        attention_mask = our_mask.unsqueeze(dim=-1) * our_mask.unsqueeze(dim=-2)
        attention_mask = torch.where(attention_mask > 0.5, 0, l_neg)

        location = torch.cat(
            (
                ca.reshape([batchsize, self.mb, -1]),
                coords.reshape([batchsize, max_len, -1]),
            ),
            dim=1,
        )
        relative_dis = (location.unsqueeze(-3) - location.unsqueeze(-2)).norm(dim=-1)
        attn_bias = relative_dis

        edge_type = h_V.new_zeros(
            [batchsize, full_len, full_len], dtype=torch.long
        )
        edge_type[relative_dis < self.dt[0]] = 1
        edge_type[relative_dis < self.dt[1]] = 2
        edge_type[relative_dis < self.dt[2]] = 3

        local_mask = torch.where(relative_dis < self.dt[0], 0, l_neg)

        if self.edge_encoding:
            edge_encode_mask = attention_mask

            edge_feat = self.edge_encoding_layer[0](input_data)
            edge_feat = self.edge_encoding_layer[1](
                edge_feat,
                attn_mask=edge_encode_mask,
                edge_type=edge_type,
                attn_bias=attn_bias,
                local_mask=local_mask,
            )
            edge_feat = edge_feat.unsqueeze(dim=1) - edge_feat.unsqueeze(dim=2)
            es = edge_feat.shape
            edge_feat = torch.exp(
                -torch.norm(
                    edge_feat.reshape(es[0], es[1], es[2], self.num_heads, -1), dim=-1
                ).permute(0, 3, 1, 2)
            )
        else:
            edge_feat = None

        x = input_data
        local_enc_feats = []
        count = 0
        return_idx = [len(self.layers) - 1]
        shared_rbf_feat = (
            torch.exp(-(((attn_bias.unsqueeze(-1) - self.layers[0].rbf_mu) / self.layers[0].rbf_sigma) ** 2))
            if len(self.layers) > 0 and self.layers[0].use_attn_bias
            else None
        )
        for layer in self.layers:
            x = layer(
                x,
                attn_mask=attention_mask,
                local_mask=local_mask,
                attn_bias=attn_bias,
                edge_type=edge_type,
                edge_feat=edge_feat,
                rbf_feat=shared_rbf_feat,
            )
            if count in return_idx:
                local_enc_feats.append(x)
            count += 1

        h_pool = h_V.new_zeros((x.shape[0], self.mb, x.shape[2]))
        for mb_index in range(self.mb):
            head_mask = our_mask.bool() & (relative_dis[:, mb_index] < self.pd)
        h_pool[:, mb_index, :] = (x * head_mask[..., None]).sum(dim=1) / head_mask.sum(
            dim=1, keepdim=True
        )
        pred_aa = self.dense(self.drop(h_pool))[:, 0, :]

        local_enc_feats = torch.cat(local_enc_feats, dim=-1)

        return local_enc_feats, pred_aa

    def forward(self, feats, atom_types, pp, coords, ca, mask, return_idx=[3]):
        prepared = self._prepare_fast_inputs(feats, atom_types, pp, coords, ca, mask)
        if prepared is not None:
            return self._forward_compressed(feats, atom_types, pp, coords, ca, prepared, expand_output=True)
        return self._forward_stock(feats, atom_types, pp, coords, ca, mask, return_idx=return_idx)


if __name__ == "__main__":
    model = Backbone().cuda()
    feats = torch.ones(2, 512, 128).long().cuda()
    coords = torch.ones(2, 512, 3).cuda()
    ca = torch.ones(2, 3).cuda()
    mask = torch.ones(2, 512).cuda()
    model(feats=feats, coords=coords, ca=ca, mask=mask)


from typing import List, Literal
import torch
import pandas as pd
import numpy as np
import torch.nn as nn
import torch.nn.functional as F

class AttentionBlock(nn.Module):
    def __init__(
        self,
        dim,
        num_heads,
        mlp_ratio=4.0,
        qkv_bias=False,
        drop=0.0,
        attn_drop=0.0,
        init_values=None,
        drop_path=0.0,
        act_layer=nn.GELU,
        norm_layer=nn.LayerNorm,
    ):
        super().__init__()
        self.norm1 = norm_layer(dim)
        self.attn = Attention(
            dim,
            num_heads=num_heads,
            qkv_bias=qkv_bias,
            attn_drop=attn_drop,
            proj_drop=drop,
        )
        self.ls1 = (
            LayerScale(dim, init_values=init_values) if init_values else nn.Identity()
        )
        self.drop_path1 = DropPath(drop_path) if drop_path > 0.0 else nn.Identity()

        self.norm2 = norm_layer(dim)
        self.mlp = Mlp(
            in_features=dim,
            hidden_features=int(dim * mlp_ratio),
            act_layer=act_layer,
            drop=drop,
        )
        self.ls2 = (
            LayerScale(dim, init_values=init_values) if init_values else nn.Identity()
        )
        self.drop_path2 = DropPath(drop_path) if drop_path > 0.0 else nn.Identity()

    def forward(self, x):
        x = x + self.drop_path1(self.ls1(self.attn(self.norm1(x))))
        x = x + self.drop_path2(self.ls2(self.mlp(self.norm2(x))))
        return x


class SiameseGraphormer(nn.Module):
    def __init__(
        self, args, hidden_channel: int = 128, num_class: int = 1, aa_dim: int = 128
    ):
        super().__init__()

        base_model = Backbone

        self.backbone = base_model(
            depth=args.depth,
            _DEFAULT_V_DIM=(aa_dim, 0),
            num_rbf=4,
            embedding_size=aa_dim,
            drop_rate=0,
            atom_drop_rate=0,
            num_dist_mask=1,
            edge_encoding=False,
            use_physical_properties_input=True,
            mask_closest_atom=False,
            dist_thres=8,
            args=args,
        )

        self.aa_dim = aa_dim
        backbone_dim = aa_dim * len(args.return_idx)
        self.max_atom = 513 * 1

        proj0_dim = backbone_dim
        if not args.clstoken_unify and self.aa_dim == backbone_dim:
            self.proj_clstoken = nn.Identity()
        else:
            self.proj_clstoken = nn.Linear(self.aa_dim, backbone_dim)
        init_values = None
        num_heads = 8

        self.regression_attn = nn.Sequential(
            AttentionBlock(dim=proj0_dim, num_heads=num_heads, init_values=init_values),
            AttentionBlock(dim=proj0_dim, num_heads=num_heads, init_values=init_values),
        )
        self.proj1 = nn.Identity()
        head_dim = proj0_dim

        self.head = nn.Sequential(
            nn.Linear(head_dim * 1, hidden_channel // 2),
            nn.BatchNorm1d(hidden_channel // 2),
            nn.SiLU(),
            nn.Linear(hidden_channel // 2, num_class),
        )

        self.args = args

        if args.freeze_backbone:
            self.backbone.requires_grad_(False)

        self.add_aa = nn.Parameter(torch.randn([1, self.aa_dim]) * 0.01)

    def _forward_stock(self, feats, atom_types, pp, coords, ca, mask, aa_feats):
        aa_embeds = self.backbone.dense[-1].weight
        aa_embeds = torch.cat([aa_embeds, self.add_aa], dim=0)

        local_env_feats, out = self.backbone(
            feats=feats,
            atom_types=atom_types,
            pp=pp,
            coords=coords,
            ca=ca,
            mask=mask,
            return_idx=self.args.return_idx,
        )

        from_feats = local_env_feats
        to_feats = local_env_feats
        bs, num_atom, _ = from_feats.shape

        hidden = from_feats.shape[-1]
        aa_embeds = self.proj_clstoken(aa_embeds)

        from_aa = aa_embeds[aa_feats[:, 0].long()].reshape(-1, 1, hidden)
        to_aa = aa_embeds[aa_feats[:, 1].long()].reshape(-1, 1, hidden)

        bs = from_feats.shape[0]
        mutations = from_aa.shape[0] // bs
        hidden = from_feats.shape[-1]

        from_feats = (
            from_feats.unsqueeze(dim=1)
            .repeat(1, mutations, 1, 1)
            .reshape(mutations * bs, -1, hidden)
        )
        from_feats = torch.cat([from_aa, from_feats[:, 1:, :]], dim=1)
        to_feats = torch.cat([to_aa, from_feats[:, 1:, :]], dim=1)

        from_feats = self.proj1(self.regression_attn(from_feats).permute(0, 2, 1)).permute(
            0, 2, 1
        )
        to_feats = self.proj1(self.regression_attn(to_feats).permute(0, 2, 1)).permute(0, 2, 1)

        feat_delta = (to_feats - from_feats)[:, :1, :].mean(dim=1)

        phenotype_delta = self.head(F.dropout(feat_delta, 0.0))

        return 2 * phenotype_delta.reshape(-1), None

    def forward(self, feats, atom_types, pp, coords, ca, mask, aa_feats):
        bb = self.backbone
        if (
            not self.training
            and not bb.training
            and not self.regression_attn.training
            and not self.head.training
            and isinstance(self.proj1, nn.Identity)
            and len(self.regression_attn) == 2
            and isinstance(self.regression_attn[0], AttentionBlock)
            and isinstance(self.regression_attn[1], AttentionBlock)
            and not self.regression_attn[0].attn.talk_head
            and not self.regression_attn[1].attn.talk_head
            and not self.regression_attn[0].training
            and not self.regression_attn[1].training
            and getattr(self.args, "return_idx", None) == [len(bb.layers) - 1]
            and isinstance(aa_feats, torch.Tensor)
            and aa_feats.ndim == 2
            and aa_feats.shape[0] >= 1
            and aa_feats.shape[1] >= 2
            and aa_feats.dtype in (torch.int64, torch.int32, torch.int16, torch.int8, torch.uint8)
            and aa_feats.device == bb.mask_node.device
        ):
            aa_min = int(aa_feats[:, :2].min().item())
            aa_max = int(aa_feats[:, :2].max().item())
            num_aa = bb.dense[-1].weight.shape[0] + self.add_aa.shape[0]
            prepared = bb._prepare_fast_inputs(feats, atom_types, pp, coords, ca, mask) if (aa_min >= 0 and aa_max < num_aa) else None
            if prepared is not None:
                x_comp, active_k, pad_p = bb._forward_compressed(feats, atom_types, pp, coords, ca, prepared, expand_output=False)
                v_len = 1 + active_k
                l_comp = v_len + (1 if pad_p > 0 else 0)
                hidden = x_comp.shape[-1]
                num_mut = aa_feats.shape[0]

                aa_embeds = self.proj_clstoken(torch.cat([bb.dense[-1].weight, self.add_aa], dim=0))
                from_aa = aa_embeds[aa_feats[:, 0].long()].reshape(num_mut, 1, hidden)
                to_aa = aa_embeds[aa_feats[:, 1].long()].reshape(num_mut, 1, hidden)
                z = torch.cat(
                    [
                        torch.cat([from_aa, to_aa], dim=0),
                        x_comp[:, 1:, :].expand(2 * num_mut, l_comp - 1, hidden),
                    ],
                    dim=1,
                )

                if pad_p >= 2:
                    reg_bias = z.new_zeros((1, 1, 1, l_comp))
                    reg_bias[0, 0, 0, v_len] = math.log(pad_p)
                else:
                    reg_bias = None

                blk0, blk1 = self.regression_attn[0], self.regression_attn[1]
                h0 = blk0.attn.num_heads
                d0 = hidden // h0
                u0 = blk0.norm1(z)
                qkv0 = blk0.attn.qkv(u0).reshape(2 * num_mut, l_comp, 3, h0, d0)
                a0 = F.scaled_dot_product_attention(
                    qkv0[:, :, 0].transpose(1, 2),
                    qkv0[:, :, 1].transpose(1, 2),
                    qkv0[:, :, 2].transpose(1, 2),
                    attn_mask=reg_bias,
                    dropout_p=0.0,
                    scale=blk0.attn.scale,
                )
                z = z + blk0.ls1(blk0.attn.proj(a0.transpose(1, 2).reshape(2 * num_mut, l_comp, hidden)))
                z = z + blk0.ls2(blk0.mlp(blk0.norm2(z)))

                # Block 1 only contributes query index 0 (CLS) to (to_feats - from_feats)[:, :1, :].
                h1 = blk1.attn.num_heads
                d1 = hidden // h1
                u1 = blk1.norm1(z)
                w1, b1 = blk1.attn.qkv.weight, blk1.attn.qkv.bias
                q1 = F.linear(u1[:, :1, :], w1[:hidden], None if b1 is None else b1[:hidden]).reshape(
                    2 * num_mut, 1, h1, d1
                ).transpose(1, 2)
                kv1 = F.linear(u1, w1[hidden:], None if b1 is None else b1[hidden:]).reshape(
                    2 * num_mut, l_comp, 2, h1, d1
                )
                a1 = F.scaled_dot_product_attention(
                    q1,
                    kv1[:, :, 0].transpose(1, 2),
                    kv1[:, :, 1].transpose(1, 2),
                    attn_mask=reg_bias,
                    dropout_p=0.0,
                    scale=blk1.attn.scale,
                )
                z_cls = z[:, :1, :] + blk1.ls1(blk1.attn.proj(a1.transpose(1, 2).reshape(2 * num_mut, 1, hidden)))
                z_cls = z_cls + blk1.ls2(blk1.mlp(blk1.norm2(z_cls)))
                from_cls, to_cls = z_cls[:, 0, :].chunk(2, dim=0)
                feat_delta = to_cls - from_cls
                phenotype_delta = self.head(feat_delta)
                return 2 * phenotype_delta.reshape(-1), None

        return self._forward_stock(feats, atom_types, pp, coords, ca, mask, aa_feats)
