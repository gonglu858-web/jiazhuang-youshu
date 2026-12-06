"""Assemble the fixed local package using the same two-page builder as the handoff trial."""
import runpy
from pathlib import Path

src = Path(__file__).resolve().parent
builder = runpy.run_path(str(src.parent / "text-handoff/build.py"))
dest = builder["base"]["ARTIFACTS"] / "C-explanation-review-A-e590bda"
builder["build"](src, dest, "C-explanation-review", "c-explanation-review",
                 "cExplanationReview1127", "书房问题说明复查")
