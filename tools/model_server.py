import os
import sys


def resolve_default_num_threads(env=None, cpu_count=None) -> str:
    """Resolve OpenMP/PyTorch CPU thread count: 1 on <=2-vCPU hosts, 2 otherwise, unless overridden."""
    source = os.environ if env is None else env
    for key in ("TORCH_NUM_THREADS", "OMP_NUM_THREADS"):
        raw = source.get(key)
        if raw is not None and str(raw).strip():
            return str(raw).strip()
    detected_cpus = (os.cpu_count() or 2) if cpu_count is None else cpu_count
    return "1" if detected_cpus <= 2 else "2"


# Configure OpenMP, MKL, and PyTorch CPU thread allocations prior to importing torch or neural modules
DEFAULT_NUM_THREADS = resolve_default_num_threads()
os.environ.setdefault("OMP_NUM_THREADS", DEFAULT_NUM_THREADS)
os.environ.setdefault("MKL_NUM_THREADS", DEFAULT_NUM_THREADS)
os.environ.setdefault("OPENBLAS_NUM_THREADS", DEFAULT_NUM_THREADS)
os.environ.setdefault("VECLIB_MAXIMUM_THREADS", DEFAULT_NUM_THREADS)
os.environ.setdefault("NUMEXPR_NUM_THREADS", DEFAULT_NUM_THREADS)

import hmac
from contextlib import asynccontextmanager
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
import uvicorn

# Add current workspace to path to allow importing tools modules
sys.path.append(os.path.abspath(os.path.dirname(os.path.dirname(__file__))))

from tools.model_server_app import models, utils
from tools.model_server_app.engine_resilience import BudgetHeaderMiddleware, register_refusal_handler
from tools.model_server_app.routers import stabilityoracle, thermompnn

# Re-export helper functions for backward compatibility (e.g. unit tests)
validate_missense_residues = utils.validate_missense_residues
from fastapi import HTTPException  # Re-export HTTPException for test compatibility

@asynccontextmanager
async def lifespan(app: FastAPI):
    # Trigger non-blocking background model warmup so uvicorn binds port 8000 immediately
    try:
        models.start_background_warmup()
    except Exception as e:
        print(f"[Model Server Error] Failed to initiate background warmup: {e}")
    yield
    models.clear_gpu_cache()

app = FastAPI(title="Missense Structural Explorer Model Server", lifespan=lifespan)

@app.middleware("http")
async def verify_secret_header(request: Request, call_next):
    # Public health check / liveness probe does not require authentication
    if request.url.path.rstrip("/") == "/health":
        return await call_next(request)

    expected_secret = os.environ.get("SIDECAR_SECRET", "").strip()
    if not expected_secret:
        return JSONResponse(
            status_code=401,
            content={"detail": "Unauthorized: SIDECAR_SECRET is not configured on the sidecar"}
        )

    client_secret = request.headers.get("X-Sidecar-Secret", "").strip()
    if not client_secret or not hmac.compare_digest(client_secret, expected_secret):
        return JSONResponse(
            status_code=401,
            content={"detail": "Unauthorized: Invalid or missing X-Sidecar-Secret header"}
        )

    response = await call_next(request)
    return response

# How long the caller will wait (X-Budget-Ms) becomes this request's deadline; the CPU gate then
# refuses to start a pass for a caller that has already given up.
app.add_middleware(BudgetHeaderMiddleware)
# A pass the gate turned away is a busy answer (503), not an internal error.
register_refusal_handler(app)

from pydantic import BaseModel

class HealthResponse(BaseModel):
    status: str
    state: str
    model_loaded: bool
    active_models: int
    models: dict[str, str]
    model_status: dict[str, str]
    model_errors: dict[str, str]

class ClearCacheResponse(BaseModel):
    status: str
    message: str

@app.get("/health", response_model=HealthResponse)
def health_check():
    with models._model_lock:
        active_models = len(models.loaded_models)
    status_snapshot = dict(models.model_status)
    errors_snapshot = dict(models.model_errors)
    is_warming = any(state in ("downloading", "loading") for state in status_snapshot.values())
    # Deployment readiness waits on this. It meant "VESM is loaded" until the language models were
    # retired; it now means at least one local model passed its startup check.
    model_loaded = any(state == "ready" for state in status_snapshot.values())
    return {
        "status": "healthy",
        "state": "warming_up" if is_warming else "ready",
        "model_loaded": model_loaded,
        "active_models": active_models,
        "models": status_snapshot,
        "model_status": status_snapshot,
        "model_errors": errors_snapshot,
    }

@app.post("/models/clear-cache", response_model=ClearCacheResponse)
def clear_model_cache():
    """Explicitly releases cached PyTorch model weights, preparation caches, and GPU RAM."""
    with models._model_lock:
        models.loaded_models.clear()
    stabilityoracle._prepared_chains.clear()
    if hasattr(stabilityoracle, "_parsed_atoms_cache"):
        stabilityoracle._parsed_atoms_cache.clear()
    thermompnn._parsed_pdb_cache.clear()
    thermompnn._wt_backbone_cache.clear()
    models.clear_gpu_cache()
    return {"status": "success", "message": "GPU memory cache cleared"}

# Register model sub-routers
app.include_router(stabilityoracle.router)
app.include_router(thermompnn.router)

if __name__ == "__main__":
    host = os.environ.get("SIDECAR_HOST", "127.0.0.1")
    port = int(os.environ.get("SIDECAR_PORT", "8000"))
    workers = int(os.environ.get("SIDECAR_WORKERS", "1"))
    if workers > 1:
        uvicorn.run("tools.model_server:app", host=host, port=port, workers=workers)
    else:
        uvicorn.run(app, host=host, port=port)

