"""Use Python 0.10.13 public names with the pinned 0.10.0 SQL and binding contract."""
import os
from pathlib import Path
import subprocess
import sys
from types import ModuleType

from python_reference import ROOT, expected
from asqueel import QueryCompiler
from asqueel.compiler import _TreeContext

# Load the two pure naming modules in a separate namespace. The reference
# checkout and the running Python package keep their own compiler globals.
root = Path(os.environ.get("ASQUEEL_PROJECTION_ROOT", ROOT / ".reference/projection")).resolve()
if (root / ".git").exists():
    actual = subprocess.check_output(["git", "-C", str(root), "rev-parse", "HEAD"], text=True).strip()
    if actual != expected["projectionCommit"]:
        raise RuntimeError(f"Unexpected projection reference {actual}")
    if subprocess.check_output(["git", "-C", str(root), "status", "--porcelain", "--untracked-files=no"]).strip():
        raise RuntimeError("The projection reference contains tracked modifications")
package = ModuleType("projection_reference_core")
package.__path__ = [str(root / "src/asqueel")]
sys.modules[package.__name__] = package
from projection_reference_core._legacy_sql import projection_columns
from projection_reference_core._projection_names import path_name


class ProjectionContext(_TreeContext):
    def projection(self, columns):
        names = {key: path_name(path) for key, path in self.references.paths.items() if path.startswith("@")}
        if names:
            columns = ", ".join(projection_columns(columns, self.adapter.asTranslator, names))
        return super().projection(columns)


class ProjectionCompiler(QueryCompiler):
    context_class = ProjectionContext
