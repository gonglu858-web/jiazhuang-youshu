"""Build the owner's list and time-limited registration route on the verified shared function."""
import argparse
from copy import copy
import hashlib
import io
import re
from pathlib import Path
import zipfile

BASE_SHA = "6611a934f9eab4e9a8373b2acad7f83ed36861b170aa6a0ab17c8b44eed7fbf4"
ENTRY = "team-trial-list.js"
ANCHOR = b"    if (event.action === 'checkTransaction') {"
DISPATCH = b"""    if (event.action.startsWith('pilot:')) {
      return require('./team-trial-list')(event, wxContext, {
        envId: options.envId, registeredActor, get, check, hash, publicProject, transaction,
        add, audit, at, requireAdmin, AppError, safeText, schemaVersion: SCHEDULE_SCHEMA_VERSION
      });
    }
"""


def build(base, destination, manager=False, worker=False, member_read=False, schedule_project=None, schedule_read=False,
          maintenance_project=None, schedule_read_project=None, record_read_project=None, primary_owner=False):
    original = base.read_bytes()
    if hashlib.sha256(original).hexdigest() != BASE_SHA:
        raise ValueError("Unexpected shared function archive")
    scripts = Path(__file__).parent
    helpers = {p.name: p.read_text(encoding="utf-8").encode() for p in (
        scripts / "templates" / ENTRY,
        scripts.parent / "cloudfunctions/memberAccess/project-registration.js",
    )}
    dispatch = DISPATCH
    if record_read_project:
        schedule_read_project = record_read_project
    if member_read or schedule_project or schedule_read or maintenance_project or schedule_read_project:
        handler = scripts / "templates/team-trial-member-read.js"
        helpers = {handler.name: handler.read_text(encoding="utf-8").encode()}
        dispatch = b"""    if (event.action.startsWith('pilot:')) {
      return require('./team-trial-member-read')(event, wxContext, {
        envId: options.envId, registeredActor, get, findPage, check, hash, publicProject
      });
    }
"""
    for project_id in (schedule_project, maintenance_project, schedule_read_project):
        if project_id is not None and not re.fullmatch(r"p_[0-9a-f]{32}", project_id):
            raise ValueError("Expected one complete pilot project ID")
    if schedule_read or schedule_read_project:
        helpers["pilot-schedule-service.js"] = (scripts.parent / "cloudfunctions/memberAccess/schedule-service.js").read_bytes()
        bound_project = f"projectId: '{schedule_read_project}', " if schedule_read_project else ""
        read_service = b"""{
          getSchedule: scheduleService.getSchedule,
          getPilotCreateReceipt: (projectId, ...args) => require('./pilot-schedule-service').createScheduleService(db,
            { now, AppError, pilot: { projectId, receiptOnly: true } }).getPilotCreateReceipt(projectId, ...args)
        }"""
        dispatch = dispatch.replace(b"hash, publicProject", b"hash, publicProject, schedule: { " + bound_project.encode() +
            b"readOnly: true, service: " + read_service + b" }")
    if record_read_project:
        helpers["site-record-read.js"] = (scripts.parent / "cloudfunctions/memberAccess/site-record-read.js").read_bytes()
        dispatch = dispatch.replace(b"hash, publicProject,", b"""hash, publicProject,
        recordReads: projectAccess => require('./site-record-read').createSiteRecordRead({
          get, findPage, now, AppError, check, storage: options.storage, projectAccess, photosOnly: true,
          historyQuery: { anyOf: clauses => db.command.or(clauses),
            lessThan: value => db.command.lt(value), lessOrEqual: value => db.command.lte(value) }
        }),""")
    if schedule_project or maintenance_project:
        project_id = schedule_project or maintenance_project
        helpers["pilot-schedule-service.js"] = (scripts.parent / "cloudfunctions/memberAccess/schedule-service.js").read_bytes()
        maintenance_setup = """      const maintenanceEpoch = () => {
        const value = process.env.TEAM_TRIAL_SCHEDULE_MAINTENANCE_EPOCH || '';
        return /^(0|[1-9]\\d*)$/.test(value) ? Number(value) : null;
      };
""" if maintenance_project else ""
        pilot_options = ", maintenanceEpoch" if maintenance_project else ""
        schedule_setup = f"""      const projectId = '{project_id}';
      const writeEnabled = () => {{
        const deadline = Date.parse(process.env.TEAM_TRIAL_SCHEDULE_WRITE_UNTIL || '');
        return Number.isFinite(deadline) && Date.now() < deadline;
      }};
{maintenance_setup}      const schedule = {{ projectId, service: require('./pilot-schedule-service').createScheduleService(db,
        {{ now, id: nextId, audit, AppError, pilot: {{ projectId, writeEnabled{pilot_options} }} }}) }};
""".encode()
        dispatch = dispatch.replace(b"      return require", schedule_setup + b"      return require").replace(
            b"hash, publicProject", b"hash, publicProject, schedule")
    if manager or worker or primary_owner:
        name = "team-trial-manager" if manager else "team-trial-worker"
        handler = scripts / "templates" / (name + ".js")
        helpers = {handler.name: handler.read_text(encoding="utf-8").encode()}
        injected = b"add, update, find, bindingNumber, audit, at,"
        dispatch = DISPATCH.replace(b"./team-trial-list", ("./" + name).encode()).replace(
            b"add, audit, at,", (b"APPID, " if worker or primary_owner else b"") + injected)
        if primary_owner:
            dispatch = dispatch.replace(b"APPID, ", b"APPID, primaryInvite: true, ")
            dispatch = b"    check(event.action.startsWith('pilot:'), 'ENTRY_DISABLED', 'Pilot invitation only');\n" + dispatch
    buffer = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(original)) as src:
        service = src.read("service.js")
        if service.count(ANCHOR) != 1 or helpers.keys() & set(src.namelist()):
            raise ValueError("Unexpected shared function layout")
        patched = service.replace(ANCHOR, dispatch + ANCHOR)
        with zipfile.ZipFile(buffer, "w") as out:
            for info in src.infolist():
                data = patched if info.filename == "service.js" else src.read(info)
                out.writestr(copy(info), data)
            for name, data in helpers.items():
                out.writestr(zipfile.ZipInfo(name), data, compress_type=zipfile.ZIP_DEFLATED)
            out.comment = src.comment
        with zipfile.ZipFile(buffer) as check:
            if check.namelist() != src.namelist() + list(helpers) or any(check.read(k) != v for k, v in helpers.items()):
                raise ValueError("Archive layout mismatch")
            for name in src.namelist():
                if check.read(name) != (patched if name == "service.js" else src.read(name)):
                    raise ValueError("Archive member mismatch: " + name)
    package = buffer.getvalue()
    with destination.open("xb") as out:
        out.write(package)
    print(f"{len(package)} bytes, SHA-256 {hashlib.sha256(package).hexdigest()}")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("base", type=Path)
    cli.add_argument("destination", type=Path)
    modes = cli.add_mutually_exclusive_group()
    modes.add_argument("--manager", action="store_true", help="Build the bounded first-manager assignment window")
    modes.add_argument("--worker", action="store_true", help="Build the bounded first demolition worker invitation")
    modes.add_argument("--primary-owner", action="store_true", help="Invite the first primary owner before demolition review")
    modes.add_argument("--member-read", action="store_true", help="Build the continuing read-only baseline for the existing pilot")
    modes.add_argument("--schedule-read", action="store_true", help="Include only the existing pilot's first schedule query")
    modes.add_argument("--schedule-project", help="Bind the first demolition schedule candidate to one full pilot project ID")
    modes.add_argument("--schedule-maintenance-project", help="Bind the maintenance-only first demolition schedule candidate")
    modes.add_argument("--schedule-read-project", help="Build schedule read-only for one explicit pilot project ID")
    modes.add_argument("--record-read-project", help="Build standing schedule and record reads for one explicit pilot project ID")
    args = cli.parse_args()
    build(args.base, args.destination, args.manager, args.worker, args.member_read, args.schedule_project, args.schedule_read,
          args.schedule_maintenance_project, args.schedule_read_project, args.record_read_project, primary_owner=args.primary_owner)
