"""Build the private two-phone candidate locally. No CLI or network calls."""
import hashlib
import io
import json
import runpy
from pathlib import Path
from zipfile import ZipFile

src = Path(__file__).resolve().parent
base = runpy.run_path(str(src.parent / "manager-inbox/build.py"))
manifest, zip_entry = base["manifest"], base["zip_entry"]
app, server = base["APP"], base["SERVER"]


def build(src, dest, project_name, package_name, function_name, title, *, shared_files=None, modules=None):
    shared_client = Path(__file__).resolve().parent / "client.js"
    sources = {"client.js": shared_client, **(shared_files or {})}
    deps = base["ROLLBACK"].read_bytes()
    digest = lambda data: hashlib.sha256(data).hexdigest()
    if digest(deps) != "6611a934f9eab4e9a8373b2acad7f83ed36861b170aa6a0ab17c8b44eed7fbf4":
        raise ValueError("Dependency archive mismatch")
    packed = io.BytesIO()
    with ZipFile(io.BytesIO(deps)) as original, ZipFile(packed, "w") as out:
        if json.loads(original.read("node_modules/wx-server-sdk/package.json"))["version"] != "3.0.1":
            raise ValueError("Unexpected wx-server-sdk")
        for entry in original.infolist():
            if entry.filename.startswith("node_modules/"):
                out.writestr(entry, original.read(entry))
        for name in ("service", "issue-service", "site-record-service", "site-media-service",
                     "site-media-access", "site-media-persist", "schedule-service"):
            zip_entry(out, name + ".js", (server / (name + ".js")).read_bytes())
        zip_entry(out, "index.js", (src / "function.js").read_bytes())
        zip_entry(out, "spec.js", sources.get("spec.js", src / "spec.js").read_bytes())
        for name, source in (modules or {}).items():
            zip_entry(out, name, source.read_bytes())
        zip_entry(out, "package.json", manifest({"name": package_name, "version": "1.0.0",
                  "main": "index.js", "private": True, "dependencies": {"wx-server-sdk": "3.0.1"}}))
    preview = {"project.config.json": manifest({"appid": "wxfb4db1615ac15531", "compileType": "miniprogram",
               "projectname": project_name, "miniprogramRoot": "miniprogram/", "setting": {"es6": True}}),
               "miniprogram/app.json": manifest({"pages": ["pages/inbox", "pages/detail"],
               "window": {"navigationBarTitleText": title}})}
    for name in ("app.js", "app.wxss", "config/cloud.js", "utils/env-gate.js"):
        preview["miniprogram/" + name] = (app / name).read_bytes()
    for name in ("spec.js", "client.js", "inbox.js", "inbox.wxml", "detail.js", "detail.wxml"):
        subdir = "pages/" if name.startswith(("inbox.", "detail.")) else ""
        preview["miniprogram/" + subdir + name] = sources.get(name, src / name).read_bytes()
    for page in ("inbox", "detail"):
        preview["miniprogram/pages/" + page + ".json"] = manifest({})
    files = {"preview/" + name: data for name, data in preview.items()}
    files[function_name + ".zip"] = packed.getvalue()
    if dest.exists():
        if {p.relative_to(dest).as_posix() for p in dest.rglob("*") if p.is_file()} != set(files):
            raise ValueError("Different output inventory")
        if any((dest / name).read_bytes() != data for name, data in files.items()):
            raise ValueError("Existing output differs")
    else:
        for name, data in files.items():
            target = dest / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open("xb") as stream:
                stream.write(data)
    print("function", len(packed.getvalue()), digest(packed.getvalue()))
    print("preview", len(preview), digest(manifest({k: digest(v) for k, v in sorted(preview.items())})))


if __name__ == "__main__":
    build(src, base["ARTIFACTS"] / "C-text-handoff-A-3567e5b", "C-text-handoff",
          "c-text-handoff", "cTextHandoff1127", "问题派工与接题")
