"""Each deployed version's own page files, kept on the host so tabs opened on an earlier version still work.

A browser tab loads code-split files ("chunks") lazily. After a deploy, a tab opened on the previous
version still asks for that version's chunks; if they are gone the app reloads itself and the user
loses the analysis on screen. So every new container also serves the chunks of a few earlier versions.

Earlier, each new container received everything the old container served, including what that one had
received in turn. Nothing ever left, the set grew to 1.1 GB, and copying it outran the deploy's time
limit. Here each version's OWN files (read from its image, which holds nothing carried in) are stored
once, under its commit, and only the newest few versions are kept, so the size stays at a few builds
however many deploys there are.

A deploy can be killed at any moment, so nothing is written in place: a version is copied into
`<commit>.tmp` and renamed when complete, and order.json is replaced in one step.
"""
import json
from pathlib import Path
import shutil

KEEP_PREVIOUS = 5
# A whole build's assets are about 10 MB; the limit covers a slow disk, not a growing set.
COPY_TIMEOUT = 300


class AssetStore:
    """One folder per version (named by commit) plus order.json, oldest first."""

    def __init__(self, root):
        self.root = Path(root)
        self.order_file = self.root / "order.json"

    def path(self, commit):
        return self.root / commit

    def staging(self, commit):
        """Where a version is copied before it is complete."""
        return self.root / f"{commit}.tmp"

    def has(self, commit):
        """True for a complete version: recorded (this happens after its copy succeeded) and not empty."""
        return commit in self.order() and self._has_files(self.path(commit))

    @staticmethod
    def _has_files(folder):
        return folder.is_dir() and any(folder.iterdir())

    def order(self):
        if not self.order_file.exists():
            return []
        try:
            return json.loads(self.order_file.read_text())
        except json.JSONDecodeError:
            print("[CD] order.json is damaged; rebuilding it from the stored versions", flush=True)
            return self._order_from_folders()

    def _order_from_folders(self):
        stored = [p for p in self.root.iterdir() if p.suffix != ".tmp" and self._has_files(p)]
        return [p.name for p in sorted(stored, key=lambda p: p.stat().st_mtime)]

    def _write_order(self, order):
        self.root.mkdir(parents=True, exist_ok=True)
        temporary = self.order_file.with_suffix(".tmp")
        temporary.write_text(json.dumps(order))
        temporary.replace(self.order_file)

    def record(self, commit):
        """Marks commit as the newest version."""
        self._write_order([c for c in self.order() if c != commit] + [commit])

    def previous(self, commit, count=KEEP_PREVIOUS):
        """The newest stored versions other than commit, oldest first."""
        return [c for c in self.order() if c != commit and self.has(c)][-count:]

    def prune(self, keep=KEEP_PREVIOUS + 1):
        order = self.order()
        for commit in order[:-keep]:
            shutil.rmtree(self.path(commit), ignore_errors=True)
        # Left by a deploy that stopped during a copy. The deploy lock allows one deploy at a time.
        for leftover in self.root.glob("*.tmp"):
            shutil.rmtree(leftover, ignore_errors=True)
        self._write_order(order[-keep:])


def save_build_assets(run, container, commit, store):
    """Stores the assets a version was built with, read from its image rather than its running copy."""
    image = run("inspect", "-f", "{{.Config.Image}}", container, capture=True).strip()
    scratch = f"mse-assets-{commit[:12]}"
    dest, staging = store.path(commit), store.staging(commit)
    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True)
    run("rm", "-f", scratch, capture=True)
    run("create", "--name", scratch, image, capture=True)
    try:
        run("cp", f"{scratch}:/app/dist/assets/.", str(staging), timeout=COPY_TIMEOUT)
    finally:
        run("rm", "-f", scratch, capture=True)
    if dest.exists():
        shutil.rmtree(dest)
    staging.replace(dest)
    store.record(commit)


def retain_assets(run, runtime, old, old_commit, candidate, commit):
    """Gives the new container the page files of the last few versions, and the old one the new files.

    The old container needs them for a rollback after the proxy switch: a tab opened on the new version
    then asks the old container for the new version's chunks.

    `run` calls the docker command line; `runtime` is the host folder for deploy state.
    """
    # The former single archive of everything ever served (1 GB by 2026-11-18) is no longer used.
    shutil.rmtree(Path(runtime) / "previous-assets", ignore_errors=True)
    store = AssetStore(Path(runtime) / "asset-generations")
    if old_commit and not store.has(old_commit):
        save_build_assets(run, old, old_commit, store)
    save_build_assets(run, candidate, commit, store)
    for previous in store.previous(commit):
        run("cp", f"{store.path(previous)}/.", f"{candidate}:/app/dist/assets", timeout=COPY_TIMEOUT)
    if old_commit != commit:  # A restart of the same version: the old container has these files already.
        run("cp", f"{store.path(commit)}/.", f"{old}:/app/dist/assets", timeout=COPY_TIMEOUT)
    store.prune()
