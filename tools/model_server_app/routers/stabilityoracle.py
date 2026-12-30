import os
import sys
import json
import math
import time
import asyncio
import functools
import hashlib
import importlib.util
import subprocess
import tempfile
import threading
import numpy as np
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from scipy.spatial import cKDTree
from tools.model_server_app import models
from tools.model_server_app.engine_resilience import GateDeadlineExceeded, SingleFlightCache, request_deadline
from tools.model_server_app.utils import validate_missense_residues
from tools.model_server_app.stability_oracle_model import SiameseGraphormer

try:
    import torch
    HAS_TORCH = True
except ImportError:
    torch = None
    HAS_TORCH = False

router = APIRouter()

class StabilityOracleRequest(BaseModel):
    sequence: str
    position: int
    wt: str
    mut: str
    wtPdb: str | None = None
    chain: str | None = None

class StabilityOracleResponse(BaseModel):
    status: str
    ddG: float | None = None
    ddg: float | None = None
    isStabilizing: bool | None = None
    contacts: int | None = None
    contactsAnalyzed: int | None = None
    provenance: str | None = None
    error: str | None = None

AA_3TO1 = {
    "CYS": "C", "ASP": "D", "SER": "S", "GLN": "Q", "LYS": "K",
    "ILE": "I", "PRO": "P", "THR": "T", "PHE": "F", "ASN": "N",
    "GLY": "G", "HIS": "H", "LEU": "L", "ARG": "R", "TRP": "W",
    "ALA": "A", "VAL": "V", "GLU": "E", "TYR": "Y", "MET": "M"
}
AA_1TO3 = {v: k for k, v in AA_3TO1.items()}

AA_INDEX = {
    "ALA": 0, "ARG": 1, "ASN": 2, "ASP": 3, "CYS": 4, "GLU": 5, "GLN": 6, "GLY": 7, "HIS": 8, "ILE": 9,
    "LEU": 10, "LYS": 11, "MET": 12, "PHE": 13, "PRO": 14, "SER": 15, "THR": 16, "TRP": 17, "TYR": 18, "VAL": 19
}

ELEMENT_MAP = lambda x: {
    "H": 0, "C": 1, "N": 2, "O": 3, "F": 4, "S": 5, "P": 6, "CL": 7, "BR": 7, "I": 7
}.get(x.strip().upper(), 8)

# The inputs the model was trained on: atoms within this distance of the variant's alpha carbon, without the variant residue.
ENVIRONMENT_RADIUS_A = 10.0
PROBE_RADIUS_A = 1.4
HYDROGEN_PARENT_MAX_A = 1.3
FALLBACK_HYDROGEN_CHARGE = 0.07
FALLBACK_RADIUS_A = 1.7

PDB2PQR_LIMIT_S = 180.0
_PDB2PQR_SEMAPHORE = threading.BoundedSemaphore(2)

# `pdb2pqr --ff=AMBER` renames residues by protonation state; the charge and radius tables are keyed by the
# 20 standard names only (the authors' inputs use them). Without this mapping every histidine, disulfide
# cysteine and neutral/protonated side chain looked up as "missing" and silently took charge 0 and the
# fallback radius.
_PROTONATION_ALIASES = {
    "HID": "HIS", "HIE": "HIS", "HIP": "HIS", "HSD": "HIS", "HSE": "HIS", "HSP": "HIS",
    "CYX": "CYS", "CYM": "CYS", "ASH": "ASP", "GLH": "GLU", "LYN": "LYS",
}


def canonical_residue_name(name: str) -> str:
    """The standard three-letter name for a residue name PDB2PQR may have rewritten for its protonation state."""
    normalized = name.strip().upper()
    return _PROTONATION_ALIASES.get(normalized, normalized)


@functools.lru_cache(maxsize=1)
def _input_tables() -> dict:
    """
    The charge and radius tables, read on first use. A missing or damaged file stops this engine with a clear message.

    This router is imported at server start, so reading the file at import would stop every engine. Empty tables would be
    worse: every charge would silently become 0 and the model would still answer.
    """
    with open(os.path.join(os.path.dirname(__file__), "..", "data", "stability_oracle_inputs.json"), encoding="utf-8") as fh:
        tables = json.load(fh)
    for name in ("heavyCharge", "hydrogenChargeByName", "hydrogenChargeByParent", "radius"):
        if not tables.get(name):
            raise ValueError(f"The StabilityOracle input tables are damaged: '{name}' is missing or empty.")
    return tables


# Adding hydrogens and measuring exposure take about a second, once per chain. Variants on one chain share the result.
# Callers treat cached entries as read-only (and do not freeze xyz flags, which PyTorch warns on via from_numpy).
_prepared_chains = SingleFlightCache(max_entries=16, copy_result=False)
_parsed_atoms_cache = SingleFlightCache(max_entries=16, copy_result=False)


class StabilityOracleArgs:
    debug = ""
    depth = 4
    return_idx = [3]
    use_clstoken = True
    clstoken_unify = False
    encoder_decoder = False
    out_prod = False
    freeze_backbone = False
    use_seq_info = False

def get_stability_oracle_model():
    from tools.model_server_app.models import loaded_models, _evict_if_needed, MAX_LOADED_MODELS, _model_lock
    model_key = "stability_oracle"
    with _model_lock:
        if model_key in loaded_models:
            loaded_models.move_to_end(model_key)
            return loaded_models[model_key][1]

        if not HAS_TORCH:
            raise RuntimeError("PyTorch is not available for StabilityOracle.")

        ckpt_path = os.path.join(os.path.dirname(__file__), "..", "checkpoints", "stability_oracle_cdna117k.pt")
        if not os.path.exists(ckpt_path):
            raise FileNotFoundError(f"StabilityOracle checkpoint not found at: {ckpt_path}")

        _evict_if_needed(MAX_LOADED_MODELS)

        print(f"[Model Server] Loading StabilityOracle model from: {ckpt_path}...")
        model = SiameseGraphormer(StabilityOracleArgs())
        ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=True)
        new_ckpt = {k.replace("module.", ""): v for k, v in ckpt.items()}
        model.load_state_dict(new_ckpt, strict=True)
        layers = getattr(model.backbone, "layers", ())
        if len(layers) > 1:
            ref_mu, ref_sigma = layers[0].rbf_mu, layers[0].rbf_sigma
            for layer in layers[1:]:
                assert torch.equal(layer.rbf_mu, ref_mu) and torch.equal(layer.rbf_sigma, ref_sigma), (
                    "Backbone layer RBF parameters diverged; shared rbf_feat optimization is invalid."
                )
        model.eval()
        print("[Model Server] StabilityOracle SiameseGraphormer loaded successfully (strict=True).")
        loaded_models[model_key] = (None, model)
        return model

def _read_chain_atoms(pdb_content: str, chain: str | None):
    """Protein atoms of the first model, the chain to score, and the first-model chains seen."""
    atoms = []
    for line in pdb_content.splitlines():
        if line.startswith("ENDMDL"):
            break  # An NMR file holds many models. Reading them all stacks copies of the chain on top of each other.
        if not line.startswith("ATOM  ") or len(line) < 54 or line[16] not in (" ", "A", "1") or line[26].strip():
            continue
        name = line[12:16].strip()
        element = line[76:78].strip() if len(line) >= 78 and line[76:78].strip() else name.lstrip("0123456789")[0]
        if element.upper() == "H":
            continue
        res_name = canonical_residue_name(line[17:20].strip().upper())
        if res_name not in AA_INDEX:
            # DNA and RNA are also ATOM records. The model was trained on protein atoms only, and the
            # charge and radius tables hold no entry for them (they would read as charge 0, radius 1.7).
            continue
        atoms.append({"line": line, "chain": (line[21].strip() or "A").upper(), "res_seq": int(line[22:26]), "res_name": res_name, "name": name})
    return atoms


def _parse_indexed_pdb(pdb_content: str) -> dict:
    """
    Indexes first-model heavy protein ATOM records once per PDB hash for variant pre-gate checks.

    Tracks contiguous per-chain text blocks when chains appear in contiguous runs and falls back to
    original file-order `(chain, line)` records when chains are interleaved so `chain_text` stays
    byte-identical to filtering `_read_chain_atoms` in file order.
    """
    chains_seen: list[str] = []
    chains_seen_set: set[str] = set()
    first_res_name: dict[tuple[str, int], str] = {}
    res_names_at: dict[tuple[str, int], set[str]] = {}
    ca_xyz: dict[tuple[str, int], np.ndarray] = {}
    coords_lists: dict[str, list[tuple[float, float, float]]] = {}
    lines_by_chain: dict[str, list[str]] = {}
    ordered_chain_lines: list[tuple[str, str]] | None = None
    closed_chains: set[str] = set()
    prev_chain: str | None = None
    is_contiguous_by_chain = True

    for line in pdb_content.splitlines():
        if line.startswith("ENDMDL"):
            break  # An NMR file holds many models. Reading them all stacks copies of the chain on top of each other.
        if not line.startswith("ATOM  ") or len(line) < 54 or line[16] not in (" ", "A", "1") or line[26].strip():
            continue
        name = line[12:16].strip()
        element = line[76:78].strip() if len(line) >= 78 and line[76:78].strip() else name.lstrip("0123456789")[0]
        if element.upper() == "H":
            continue
        res_name = canonical_residue_name(line[17:20].strip().upper())
        if res_name not in AA_INDEX:
            continue
        ch = (line[21].strip() or "A").upper()
        res_seq = int(line[22:26])
        x = float(line[30:38])
        y = float(line[38:46])
        z = float(line[46:54])

        if ch not in chains_seen_set:
            chains_seen_set.add(ch)
            chains_seen.append(ch)
            coords_lists[ch] = []
            if is_contiguous_by_chain:
                lines_by_chain[ch] = []

        key = (ch, res_seq)
        first_res_name.setdefault(key, res_name)
        res_names_at.setdefault(key, set()).add(res_name)
        if name == "CA":
            ca_xyz.setdefault(key, np.array([x, y, z], dtype=np.float64))
        coords_lists[ch].append((x, y, z))

        if is_contiguous_by_chain:
            if ch != prev_chain:
                if ch in closed_chains:
                    is_contiguous_by_chain = False
                    ordered_chain_lines = [(c, ln) for c in chains_seen for ln in lines_by_chain[c]]
                    lines_by_chain.clear()
                else:
                    if prev_chain is not None:
                        closed_chains.add(prev_chain)
                    lines_by_chain[ch].append(line)
                prev_chain = ch
            else:
                lines_by_chain[ch].append(line)

        if not is_contiguous_by_chain:
            ordered_chain_lines.append((ch, line))

    coords_by_chain = {ch: np.asarray(rows, dtype=np.float64) for ch, rows in coords_lists.items()}
    block_by_chain = {ch: "\n".join(lines_by_chain[ch]) for ch in chains_seen} if is_contiguous_by_chain else {}
    return {
        "chains_seen": chains_seen,
        "first_res_name": first_res_name,
        "res_names_at": res_names_at,
        "ca_xyz": ca_xyz,
        "coords_by_chain": coords_by_chain,
        "is_contiguous_by_chain": is_contiguous_by_chain,
        "block_by_chain": block_by_chain,
        "ordered_chain_lines": ordered_chain_lines,
    }


def _build_golden_sphere(count: int = 100) -> np.ndarray:
    golden = math.pi * (3 - math.sqrt(5))
    idx = np.arange(count)
    heights = 1 - 2 * (idx + 0.5) / count
    rings = np.sqrt(1 - heights ** 2)
    sphere = np.stack([np.cos(golden * idx) * rings, heights, np.sin(golden * idx) * rings], axis=1)
    sphere.setflags(write=False)
    return sphere


_GOLDEN_SPHERE_100 = _build_golden_sphere(100)


def _shrake_rupley_areas(xyz: np.ndarray, radii: np.ndarray, subset_indices: list[int] | None = None) -> np.ndarray:
    """Solvent-exposed area of each requested heavy atom: the share of surface points uncovered by neighbors."""
    sphere = _GOLDEN_SPHERE_100
    expanded = radii + PROBE_RADIUS_A
    tree = cKDTree(xyz)
    targets = range(len(xyz)) if subset_indices is None else subset_indices
    areas = np.zeros(len(targets))
    max_expanded = expanded.max() if len(expanded) > 0 else PROBE_RADIUS_A
    for out_idx, i in enumerate(targets):
        r_i = expanded[i]
        neighbours = tree.query_ball_point(xyz[i], r=r_i + max_expanded)
        others = [j for j in neighbours if j != i]
        if not others:
            areas[out_idx] = 4 * math.pi * r_i ** 2
            continue
        other_idx = np.asarray(others, dtype=np.intp)
        diff_centers = xyz[other_idx] - xyz[i]
        cand_mask = np.sum(diff_centers * diff_centers, axis=1) < (r_i + expanded[other_idx]) ** 2
        other_idx = other_idx[cand_mask]
        if len(other_idx) == 0:
            areas[out_idx] = 4 * math.pi * r_i ** 2
            continue
        points = xyz[i] + sphere * r_i
        d2 = np.sum((points[:, None, :] - xyz[other_idx][None, :, :]) ** 2, axis=2)
        free = ~(d2 < (expanded[other_idx] ** 2)).any(axis=1)
        areas[out_idx] = 4 * math.pi * r_i ** 2 * free.mean()
    return areas


def _run_pdb2pqr_lines(chain_pdb_text: str, allowed_s: float) -> list[str] | None:
    """Runs PDB2PQR in a bounded subprocess (max 2 concurrent) so caller deadlines can terminate slow chains."""
    started = time.monotonic()
    if not _PDB2PQR_SEMAPHORE.acquire(timeout=max(0.001, allowed_s)):
        raise GateDeadlineExceeded("PDB2PQR slot wait exceeded the caller's deadline.")
    try:
        remaining_s = max(0.001, allowed_s - (time.monotonic() - started))
        with tempfile.TemporaryDirectory() as folder:
            source, output = os.path.join(folder, "chain.pdb"), os.path.join(folder, "chain.pqr")
            with open(source, "w", newline="\n") as fh:
                fh.write(chain_pdb_text)
            try:
                done = subprocess.run(
                    [sys.executable, "-m", "pdb2pqr", "--ff=AMBER", "--noopt", "--nodebump", "--keep-chain", "--drop-water", source, output],
                    capture_output=True, text=True, timeout=remaining_s,
                )
            except subprocess.TimeoutExpired as expired:
                raise GateDeadlineExceeded("PDB2PQR did not finish before the caller's deadline.") from expired
            if done.returncode != 0 or not os.path.exists(output):
                return None
            with open(output, encoding="utf-8") as fh:
                return [line for line in fh if line.startswith("ATOM")]
    finally:
        _PDB2PQR_SEMAPHORE.release()


def _prepare_chain(chain_pdb_text: str):
    """
    Hydrogens from PDB2PQR and the charge/radii of every atom for the given chains.
    Whole-chain Shrake-Rupley SASA is deferred until featurization so only atoms inside the 10 A sphere are evaluated.
    """
    limit = request_deadline.get()
    allowed_s = PDB2PQR_LIMIT_S if limit is None else min(PDB2PQR_LIMIT_S, max(0.0, limit - time.monotonic()))
    if limit is not None and allowed_s <= 0.0:
        raise GateDeadlineExceeded("The caller's deadline passed before PDB2PQR preparation could start.")
    lines = _run_pdb2pqr_lines(chain_pdb_text, allowed_s)
    if lines is None:
        return {"refused": "PDB2PQR could not add hydrogens to this chain, so StabilityOracle cannot score it."}

    names, res_names, res_seqs, chains, elements = [], [], [], [], []
    xyz = np.zeros((len(lines), 3))
    for i, line in enumerate(lines):
        name = line[12:16].strip()
        bare = name.lstrip("0123456789")
        names.append(name)
        res_names.append(canonical_residue_name(line[17:20].strip()))
        res_seqs.append(int(line[22:26]))
        chains.append((line[21].strip() or "A").upper())
        elements.append("H" if bare.startswith("H") else bare[0])
        xyz[i] = [float(line[30:38]), float(line[38:46]), float(line[46:54])]

    tables = _input_tables()
    heavy = np.array([i for i, el in enumerate(elements) if el != "H"])
    radii = np.array([tables["radius"].get(f"{res_names[i]} {names[i]}", FALLBACK_RADIUS_A) for i in heavy])

    charge = np.zeros(len(lines))
    need_parent = []
    heavy_charge_tbl = tables["heavyCharge"]
    h_name_tbl = tables["hydrogenChargeByName"]
    for i in range(len(lines)):
        if elements[i] != "H":
            charge[i] = heavy_charge_tbl.get(f"{res_names[i]} {names[i]}", 0.0)
        else:
            by_name = h_name_tbl.get(f"{res_names[i]} {names[i]}")
            if by_name is not None:
                charge[i] = by_name
            else:
                need_parent.append(i)
    if need_parent and len(heavy) > 0:
        parents = cKDTree(xyz[heavy])
        dists, nearests = parents.query(xyz[need_parent])
        h_parent_tbl = tables["hydrogenChargeByParent"]
        for i, distance, nearest in zip(need_parent, dists, nearests):
            parent = heavy[nearest]
            charge[i] = h_parent_tbl.get(f"{res_names[parent]} {names[parent]}", FALLBACK_HYDROGEN_CHARGE) if distance <= HYDROGEN_PARENT_MAX_A else FALLBACK_HYDROGEN_CHARGE
    elif need_parent:
        for i in need_parent:
            charge[i] = FALLBACK_HYDROGEN_CHARGE
    return {
        "xyz": xyz,
        "names": names,
        "res_seqs": np.array(res_seqs),
        "chains": np.array(chains),
        "elements": elements,
        "charge": charge,
        "heavy": heavy,
        "radii": radii,
        "exposure": None,
    }


def featurize_pdb_for_stability_oracle(
    pdb_content: str,
    position: int,
    wt: str,
    mut: str,
    max_atoms: int = 512,
    chain: str | None = None
):
    """
    The model's inputs for one variant, built from a PDB file.

    The authors' pipeline is not published as code, so this follows what their published inputs show: the chain and any partner
    touching the site, hydrogens present, atoms within 10 A of the variant's alpha carbon without the variant residue, and a charge and a solvent exposure
    per atom. Against their published predictions this reaches r 0.88 on proteins that share no UniProt entry with the sets used to build or compare recipes, not an exact match: their charge method is not identified. See doc/STABILITY_ORACLE_INPUTS_RESEARCH.md.
    """
    wt3 = AA_1TO3.get(wt.upper(), wt.upper())
    mut3 = AA_1TO3.get(mut.upper(), mut.upper())
    requested_chain = (chain or "").strip().upper()

    pdb_hash = hashlib.sha256(pdb_content.encode("utf-8")).hexdigest()
    indexed = _parsed_atoms_cache.get_or_compute(pdb_hash, lambda: _parse_indexed_pdb(pdb_content))
    chains_seen = indexed["chains_seen"]
    if not chains_seen:
        raise ValueError("No valid protein ATOM records found in PDB structure.")

    if requested_chain and requested_chain in chains_seen:
        target_chain = requested_chain
    else:
        # Match chain holding the requested position (and wild-type residue when heteromers differ),
        # in file chain order (`chains_seen`) to match ThermoMPNN's chain precedence.
        res_names_at = indexed["res_names_at"]
        matching_chains = [ch for ch in chains_seen if (ch, position) in res_names_at]
        if len(matching_chains) > 1 and wt3 in AA_INDEX:
            wt_matching = [ch for ch in matching_chains if wt3 in res_names_at[(ch, position)]]
            if wt_matching:
                matching_chains = wt_matching
        target_chain = matching_chains[0] if matching_chains else chains_seen[0]

    alpha_xyz = indexed["ca_xyz"].get((target_chain, position))
    if alpha_xyz is None:
        raise ValueError(f"Alpha carbon (CA) for position {position} on chain {target_chain} not found in PDB structure.")
    actual_wt3 = indexed["first_res_name"][(target_chain, position)]
    if wt3 in AA_INDEX and actual_wt3 != wt3:
        raise ValueError(
            f"Wild-type residue mismatch at position {position} on chain {target_chain}: "
            f"structure has {actual_wt3}, expected {wt3} ({wt.upper()})."
        )

    # The variant's chain, plus any partner chain that touches the site: a neighbouring chain is part of the environment. Measured
    # on S669 before adopting it: r with published 0.786 to 0.812. Other chains are left out so a large complex stays affordable.
    if len(chains_seen) == 1:
        chains_used = {target_chain}
    else:
        coords_by_chain = indexed["coords_by_chain"]
        chains_used = {target_chain}
        for ch in chains_seen:
            if ch == target_chain:
                continue
            diffs = coords_by_chain[ch] - alpha_xyz
            dists = np.linalg.norm(diffs, axis=1)
            if bool((dists < ENVIRONMENT_RADIUS_A - 1e-11).any()):
                chains_used.add(ch)
            else:
                boundary_mask = dists <= ENVIRONMENT_RADIUS_A + 1e-11
                if bool(boundary_mask.any()) and any(
                    np.linalg.norm(row) < ENVIRONMENT_RADIUS_A for row in diffs[boundary_mask]
                ):
                    chains_used.add(ch)

    if indexed["is_contiguous_by_chain"]:
        block_by_chain = indexed["block_by_chain"]
        chain_text = (
            block_by_chain[target_chain]
            if len(chains_used) == 1
            else "\n".join(block_by_chain[ch] for ch in chains_seen if ch in chains_used)
        ) + "\nEND\n"
    else:
        chain_text = "\n".join(ln for ch, ln in indexed["ordered_chain_lines"] if ch in chains_used) + "\nEND\n"

    limit = request_deadline.get()
    if limit is not None and time.monotonic() >= limit:
        raise GateDeadlineExceeded("The caller's deadline passed before chain preparation could start.")

    prepared = _prepared_chains.get_or_compute(hashlib.sha256(chain_text.encode()).hexdigest(), lambda: _prepare_chain(chain_text))
    if "refused" in prepared:
        raise ValueError(prepared["refused"])

    xyz, res_seqs, atom_chains = prepared["xyz"], prepared["res_seqs"], prepared["chains"]
    in_variant_residue = (res_seqs == position) & (atom_chains == target_chain)
    alpha = next((i for i in np.flatnonzero(in_variant_residue) if prepared["names"][i] == "CA"), None)
    if alpha is None:
        raise ValueError(f"Alpha carbon (CA) for position {position} on chain {target_chain} not found after hydrogen preparation.")
    distance = np.linalg.norm(xyz - xyz[alpha], axis=1)
    keep = [i for i in np.argsort(distance, kind="stable") if distance[i] < ENVIRONMENT_RADIUS_A and not in_variant_residue[i]][:max_atoms]

    exposure_arr = prepared.get("exposure")
    if exposure_arr is None:
        local_exposure = np.zeros(len(xyz))
        keep_heavy_atoms = np.asarray([i for i in keep if prepared["elements"][i] != "H"], dtype=np.intp)
        if len(keep_heavy_atoms) > 0:
            heavy = prepared["heavy"]
            radii = prepared["radii"]
            max_all_exp = (float(radii.max()) if len(radii) > 0 else 0.0) + PROBE_RADIUS_A
            cutoff = float(distance[keep_heavy_atoms].max()) + 2.0 * max_all_exp + 1e-5
            local_mask = distance[heavy] <= cutoff
            local_heavy = heavy[local_mask]
            subset_local = np.searchsorted(local_heavy, keep_heavy_atoms).tolist()
            areas = _shrake_rupley_areas(xyz[local_heavy], radii[local_mask], subset_indices=subset_local)
            local_exposure[keep_heavy_atoms] = areas
        exposure_arr = local_exposure

    coords_tensor = torch.zeros([1, max_atoms, 3], dtype=torch.float32)
    atom_types_tensor = torch.zeros([1, max_atoms], dtype=torch.long)
    pp_tensor = torch.zeros([1, max_atoms, 2], dtype=torch.float32)
    mask_tensor = torch.zeros([1, max_atoms], dtype=torch.float32)
    for slot, i in enumerate(keep):
        coords_tensor[0, slot] = torch.from_numpy(xyz[i]).float()
        atom_types_tensor[0, slot] = ELEMENT_MAP(prepared["elements"][i])
        pp_tensor[0, slot, 0] = float(prepared["charge"][i])
        pp_tensor[0, slot, 1] = float(exposure_arr[i])
        mask_tensor[0, slot] = 1.0

    ca_tensor = torch.from_numpy(xyz[alpha]).float().reshape(1, 3)
    aa_feats = torch.tensor([[AA_INDEX.get(wt3, 0), AA_INDEX.get(mut3, 0)]], dtype=torch.long)
    contacts = sum(1 for i in keep if prepared["elements"][i] != "H")
    return coords_tensor, atom_types_tensor, pp_tensor, ca_tensor, mask_tensor, aa_feats, contacts

def predict_stabilityoracle_sync(req: StabilityOracleRequest):
    validate_missense_residues(req.wt, req.mut)

    if not req.wtPdb:
        raise HTTPException(
            status_code=400,
            detail="StabilityOracle requires an active wild-type 3D structure (wtPdb). None was provided."
        )

    try:
        model = get_stability_oracle_model()
        _input_tables()
        if importlib.util.find_spec("pdb2pqr") is None:
            raise RuntimeError("PDB2PQR is not installed, so hydrogens cannot be added. Rebuild the model server image.")
    except Exception as e:
        raise HTTPException(
            status_code=503,
            detail=f"StabilityOracle model initialization failed: {e}"
        )

    try:
        coords, atom_types, pp, ca, mask, aa_feats, contacts = featurize_pdb_for_stability_oracle(
            req.wtPdb, req.position, req.wt, req.mut, chain=req.chain
        )
    except ValueError as ve:
        status_code = 422 if "mismatch" in str(ve).lower() or "not found" in str(ve).lower() else 400
        raise HTTPException(status_code=status_code, detail=str(ve))
    except GateDeadlineExceeded:
        raise  # A busy answer, which the server turns into a 503. It is not a failure of this variant.
    except Exception as fe:
        raise HTTPException(status_code=500, detail=f"PDB featurization failed: {fe}")

    try:
        with models.cpu_gate.acquire(priority=1), torch.inference_mode():
            pred, _ = model([None], atom_types, pp, coords, ca, mask, aa_feats)
            # The authors' published value is -output/2: their embeddings reproduce their predictions exactly
            # with this conversion (r 1.00000 on 42 p53 variants). Positive = destabilizing, as in the app.
            ddg = -float(pred.item()) / 2

        return {
            "status": "success",
            "ddG": round(ddg, 4),
            "ddg": round(ddg, 4),
            # Raw sidecar cutoff (< -0.5 kcal/mol on reconstructed -pred/2 scale); app display marks (±0.5/+1.0) await held-out recalibration.
            "isStabilizing": ddg < -0.5,
            "contacts": contacts,
            "contactsAnalyzed": contacts,
            "provenance": "Stability Oracle (Diaz et al. 2024 - Graph Transformer)"
        }
    except GateDeadlineExceeded:
        raise
    except Exception as ie:
        raise HTTPException(status_code=500, detail=f"StabilityOracle inference failed: {ie}")

@router.post("/predict/stabilityoracle", response_model=StabilityOracleResponse)
async def predict_stabilityoracle(req: StabilityOracleRequest):
    return await asyncio.to_thread(predict_stabilityoracle_sync, req)
