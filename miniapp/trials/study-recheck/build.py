"""Package only the manager's outstanding version-3 review."""
import runpy
from pathlib import Path

src = Path(__file__).resolve().parent
prior = src.parent / "explanation-review"
builder = runpy.run_path(str(src.parent / "text-handoff/build.py"))
builder["build"](src, builder["base"]["ARTIFACTS"] / "C-study-recheck-aa3b103",
                 "C-study-recheck", "c-study-recheck", "cExplanationReview1127", "书房复查",
                 shared_files={"spec.js": prior / "spec.js", "detail.js": prior / "detail.js"},
                 modules={"original.js": prior / "function.js"})
