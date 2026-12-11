"""Build the two cloud function ZIPs for a single pilot demolition application."""
import argparse
import json
from pathlib import Path
import re
import zipfile

ROOT = Path(__file__).resolve().parent.parent / "cloudfunctions"
CONFIG_MARKER = "module.exports = config;"


def build(spec_path, destination):
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    patterns = {
        "projectId": r"p_[a-f0-9]{32}",
        "ownerUserId": r"u_[a-f0-9]{40}",
        "workerUserId": r"u_[a-f0-9]{40}",
        "scheduleId": r"s_[a-zA-Z0-9_-]{1,98}",
        "envId": r"[a-zA-Z0-9_-]+",
        "bucket": r"[a-z0-9-]+-\d+",
        "probeBinarySha256": r"[a-f0-9]{64}",
    }
    for key, pattern in patterns.items():
        if not isinstance(spec.get(key), str) or not re.fullmatch(pattern, spec[key]):
            raise ValueError(f"Invalid {key}")
    for key in ("endsAtMs", "probeBinaryExpectedSize"):
        if type(spec.get(key)) is not int or not 0 < spec[key] <= 2**53 - 1:
            raise ValueError(f"Invalid {key}")
    if not isinstance(spec.get("probeBinaryPath"), str) or not spec["probeBinaryPath"]:
        raise ValueError("Expected the reviewed probe path")
    if type(spec.get("writeEnabled")) is not bool:
        raise ValueError("Expected explicit writeEnabled")
    platform = spec["platform"]
    hosts = platform["tempUrlHostAllowlist"]
    if not all(platform.get(key) is True for key in ("rulesVerified", "tempUrlHostVerified", "imageParamsVerified")) or (
        not isinstance(hosts, list) or not hosts or any(not isinstance(host, str) or not re.fullmatch(r"[a-z0-9.-]+", host) for host in hosts)
    ):
        raise ValueError("Expected reviewed storage, host and photo settings")
    runtime = {key: spec[key] for key in ("envId", "bucket", "probeBinaryPath", "probeBinarySha256", "probeBinaryExpectedSize")}
    runtime["enabled"] = True
    runtime["platform"] = {key: platform[key] for key in ("rulesVerified", "tempUrlHostVerified", "imageParamsVerified", "tempUrlHostAllowlist")}
    runtime["pilotAdmission"] = {
        "enabled": True, "projectId": spec["projectId"], "ownerUserId": spec["ownerUserId"],
        "singleDemolition": {"scheduleId": spec["scheduleId"], "workerUserId": spec["workerUserId"], "scheduleVersion": 1},
        "stages": {"enabled": True, "writeEnabled": spec["writeEnabled"], "endsAtMs": spec["endsAtMs"]},
    }
    destination.mkdir()
    for name, config_name in (("memberAccess", "media-config.js"), ("siteMedia", "config.js")):
        with zipfile.ZipFile(destination / f"{name}.zip", "x") as archive:
            for source in sorted((ROOT / name).iterdir()):
                if source.suffix != ".js" and source.name != "package.json":
                    continue
                data = source.read_bytes()
                if source.name == config_name:
                    template = data.decode("utf-8")
                    if template.count(CONFIG_MARKER) != 1:
                        raise ValueError(f"Unexpected configuration template for {name}")
                    data = template.replace(CONFIG_MARKER, "module.exports = { ...config, ..." + json.dumps(runtime) + " };").encode()
                archive.writestr(zipfile.ZipInfo(source.name), data, compress_type=zipfile.ZIP_DEFLATED)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("spec", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    build(args.spec, args.destination)
