"""Assemble the local C manager inbox candidate without installing or deploying."""
import hashlib
import io
import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

SOURCE = Path(__file__).resolve().parent
MINI = SOURCE.parents[1]
APP = MINI / "miniprogram"
SERVER = MINI / "cloudfunctions/memberAccess"
ARTIFACTS = MINI.parent / "artifacts"
OUTPUT = ARTIFACTS / "C-manager-inbox-50faea0"
ROLLBACK = ARTIFACTS / "C-rectification-packages-a8c5a3d-20261126/memberAccess-rollback-20261122.zip"


def manifest(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()


def zip_entry(archive, name, data):
    info = ZipInfo(name, date_time=(2026, 11, 27, 0, 0, 0))
    info.create_system = 3
    info.external_attr = 0o100644 << 16
    archive.writestr(info, data, compress_type=ZIP_DEFLATED)


def assemble():
    rollback = ROLLBACK.read_bytes()
    if hashlib.sha256(rollback).hexdigest() != "6611a934f9eab4e9a8373b2acad7f83ed36861b170aa6a0ab17c8b44eed7fbf4":
        raise ValueError("Rollback package fingerprint mismatch")
    packed = io.BytesIO()
    with ZipFile(io.BytesIO(rollback)) as original, ZipFile(packed, "w") as target:
        for item in original.infolist():
            if item.filename.startswith("node_modules/"):
                target.writestr(item, original.read(item))
        sdk = json.loads(target.read("node_modules/wx-server-sdk/package.json"))
        if sdk["version"] != "3.0.1":
            raise ValueError("Unexpected wx-server-sdk")
        for name in ("service", "issue-service", "site-record-service", "site-media-service",
                     "site-media-access", "site-media-persist", "schedule-service"):
            zip_entry(target, name + ".js", (SERVER / (name + ".js")).read_bytes())
        zip_entry(target, "index.js", (SOURCE / "function/index.js").read_bytes())
        zip_entry(target, "package.json", manifest({"name": "c-manager-inbox-read", "version": "1.0.0",
                  "main": "index.js", "private": True, "dependencies": {"wx-server-sdk": "3.0.1"}}))
    preview = {
        "project.config.json": manifest({"appid": "wxfb4db1615ac15531", "compileType": "miniprogram",
            "projectname": "C-manager-inbox-read", "miniprogramRoot": "miniprogram/", "setting": {"es6": True}}),
        "miniprogram/app.json": manifest({"pages": ["pages/inbox"],
            "window": {"navigationBarTitleText": "管家待我跟进"}}),
        "miniprogram/pages/inbox.js": (SOURCE / "page.js").read_bytes(),
        "miniprogram/pages/inbox.json": manifest({}),
        "miniprogram/pages/inbox.wxml": (SOURCE / "page.wxml").read_bytes(),
        "miniprogram/pages/manager-tasks.wxml": (APP / "pages/issues/manager-tasks.wxml").read_bytes(),
    }
    for name in ("app.js", "app.wxss", "utils/env-gate.js", "utils/issue-client.js",
                 "config/cloud.js", "config/issue-entry-proof.js"):
        preview["miniprogram/" + name] = (APP / name).read_bytes()
    files = {**{"preview/" + key: value for key, value in preview.items()},
             "cManagerInboxRead1127.zip": packed.getvalue()}
    if OUTPUT.exists():
        if {p.relative_to(OUTPUT).as_posix() for p in OUTPUT.rglob("*") if p.is_file()} != set(files):
            raise ValueError("Existing candidate contains different files")
        for key, value in files.items():
            if (OUTPUT / key).read_bytes() != value:
                raise ValueError("Existing candidate differs: " + key)
    else:
        OUTPUT.mkdir()
        for key, value in files.items():
            dest = OUTPUT / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open("xb") as stream:
                stream.write(value)
    for label, data in [("function", packed.getvalue()), ("preview manifest", manifest({
            key: hashlib.sha256(value).hexdigest() for key, value in sorted(preview.items())}))]:
        print(label, len(data), hashlib.sha256(data).hexdigest())


if __name__ == "__main__":
    assemble()
