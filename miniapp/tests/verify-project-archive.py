"""Open the page-produced ZIP using independent readers and verify against source hashes."""
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import sys
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import zipfile

from pypdf import PdfReader
from PIL import Image

EXPECTED, PROJECT, COMPLETED_AT = json.loads(sys.argv[1]), sys.argv[2], sys.argv[3]
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"


def digest(content):
    return hashlib.sha256(content).hexdigest()


def read_workbook(file):
    result = {}
    with zipfile.ZipFile(file) as book:
        workbook = ET.fromstring(book.read("xl/workbook.xml"))
        rels = ET.fromstring(book.read("xl/_rels/workbook.xml.rels"))
        targets = {node.attrib["Id"]: node.attrib["Target"] for node in rels}
        for sheet in workbook.findall(".//s:sheet", NS):
            target = targets[sheet.attrib[REL + "id"]]
            sheet_file = target.lstrip("/") if target.startswith("/") else "xl/" + target
            rows = ET.fromstring(book.read(sheet_file)).findall(".//s:row", NS)
            cells = []
            for row in rows:
                values = {}
                for cell in row.findall("s:c", NS):
                    assert cell.find("s:f", NS) is None, cell.attrib
                    column = cell.attrib["r"].rstrip("0123456789")
                    values[column] = cell.findtext(".//s:t", default="", namespaces=NS) or cell.findtext(
                        "s:v", default="", namespaces=NS
                    )
                cells.append(values)
            result[sheet.attrib["name"]] = cells[1:]
    return result


with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    names = archive.namelist()
    assert len(names) == len(set(names)) and archive.testzip() is None
    assert all(not PurePosixPath(name).is_absolute() and ".." not in PurePosixPath(name).parts for name in names)
    assert all("draw_foreign" not in name and "sr_foreign" not in name for name in names)
    if "inspect" in EXPECTED:
        tables = read_workbook(io.BytesIO(archive.read("项目明细.xlsx")))
        detail = [r["A"] for r in tables["材料"] if r["B"] == "当前批次"]
        assert detail == EXPECTED["batches"], detail
        if "extra" in EXPECTED:
            rows = [r for r in tables["增项"] if r["A"] == EXPECTED["extra"]]
            assert [(r["B"], r["C"]) for r in rows] == [("1", "add"), ("2", "approve"), ("3", "revise")]
            for row, (name, stage, price, quote_version) in zip(rows, EXPECTED["quotes"]):
                facts = json.loads(row["L"])
                assert row["E"] == facts["proposal"]["name"] == name
                assert facts["proposal"]["stage"] == stage and facts["proposal"]["price"]["total"] == price
                assert facts["proposalVersion"] == quote_version
                if row["C"] != "approve":
                    attachment = row["K"]
                    assert attachment.startswith("影像/" + stage + "/增项/" + row["A"] + "/第" + row["B"] + "版/")
                    assert attachment.endswith("/同名报价.txt") and archive.read(attachment).decode("utf-8") == name
            assert any(r["A"] == EXPECTED["issue"] and r.get("M") == EXPECTED["basis"] for r in tables["问题"])
        result = {"batches": detail, "extracted": len(names)}
        if "material" in EXPECTED:
            material = []
            for row in tables["材料"]:
                assert row["A"] == "batch_archive"
                form = row["E"].split(" / ")
                assert len(form) == 7, form
                material.append([row["C"], form[3], form[4]])
            assert material == EXPECTED["material"], material
            result["material"] = material
        print(json.dumps(result, ensure_ascii=True))
        sys.exit(0)
    with tempfile.TemporaryDirectory(prefix="project-archive-check-") as temp:
        archive.extractall(temp)
        root = Path(temp)
        report = PdfReader(root / "项目总报告.pdf")
        text = "\n".join(page.extract_text() for page in report.pages)
        for phrase in ("项目总报告", "虚构测试·同名档案", PROJECT, COMPLETED_AT, "已完工", "虚构负责人",
                       "开槽位置偏差", "反馈已结束", "虚构水管", "已确认", "竣工验收与交付", "复核通过",
                       "施工进度（53）", "施工进度第53条"):
            assert phrase in text, phrase
        tables = read_workbook(root / "项目明细.xlsx")
        assert len(tables["人员"]) == 4
        construction = tables["施工"]
        assert [row["A"] for row in construction] == ["sr_archive_%02d" % n for n in range(1, 54)]
        assert construction[0]["H"] == "=现场录入文字"
        assert construction[0]["B"] == "管家巡检" and construction[1]["B"] == "师傅日常记录"
        assert construction[0]["D"] == "水电" and construction[0]["E"] == "2026-12-01"
        assert "另项目独有文字" not in text
        assert len(tables["问题"]) == 3 and tables["问题"][-1]["H"] == "历史主业主"
        assert len(tables["材料"]) == 3 and tables["材料"][0]["D"] == "已确认"
        assert len(tables["验收"]) == 2 and {row["D"] for row in tables["验收"]} == {"已送审", "通过"}
        assert len(tables["增项"]) == 2 and tables["增项"][-1]["F"] == "现场需求取消"
        assert any(row["C"] == "确认更正" and row["D"] == "历史复核管家" for row in tables["操作时间"])
        attachments = tables["影像索引"]
        by_path = {row["E"]: row for row in attachments}
        assert len(by_path) == len(attachments) == len(names) - 3
        assert set(names) - {"项目总报告.pdf", "项目明细.xlsx", "全景链接清单.txt"} == set(by_path)
        assert {row["B"] for row in attachments} == set(EXPECTED) - {"draw_foreign"}
        for relative, row in by_path.items():
            content = (root / relative).read_bytes()
            assert digest(content) == row["G"] == EXPECTED[row["B"]], relative
            assert len(content) == int(row["F"]), relative
            if row["B"] in ("A", "B", "B-prime", "C", "render_v1", "panorama_v1"):
                with Image.open(root / relative) as image:
                    image.load()
                    assert image.size == (32, 32)
            if row["B"] == "pdf_v2":
                assert len(PdfReader(root / relative).pages) == 1
            if row["B"] == "batch-video" and "/当前/" in relative:
                stream = subprocess.check_output(
                    ["ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", str(root / relative)]
                )
                assert stream.strip() == b"video"
        current = construction[0]["M"].splitlines()
        assert [by_path[file]["B"] for file in current] == ["A", "B-prime", "C"]
        corrected, waiting = tables["影像更正"]
        assert corrected["B"] == "corr_confirmed" and corrected["C"] == "已更正"
        assert corrected["F"] == "原图角度错误" and corrected["G"] == "历史巡检管家" and corrected["I"] == "管家"
        assert corrected["J"] == "2026-12-01T09:10:00.000Z"
        assert corrected["K"] == "历史复核管家" and corrected["M"] == "管家"
        assert corrected["N"] == "2026-12-01T10:15:00.000Z"
        assert by_path[corrected["O"]]["B"] == "B" and "已更正" in corrected["O"]
        assert by_path[corrected["P"]]["B"] == "B-prime"
        assert [by_path[file]["B"] for file in corrected["Q"].splitlines()] == ["A", "B", "C"]
        assert waiting["B"] == "corr_pending" and waiting["C"] == "待确认" and not waiting["N"]
        assert by_path[waiting["P"]]["B"] == "C-proposal" and waiting["P"] not in current
        designs = tables["设计资料"]
        draws = [row for row in designs if row["B"] == "施工图"]
        assert len(designs) == 4 and len(draws) == 2
        for row in draws:
            source = row["K"].splitlines()[0]
            assert "第" + row["E"] + "版" in source
            assert PurePosixPath(source).name == "同名管线图.dwg"
            assert by_path[source]["B"] == "draw_v" + row["E"]
        for sheet, column in (("施工", "M"), ("问题", "L"), ("材料", "K"), ("验收", "J"), ("设计资料", "K")):
            assert all(value in names for row in tables[sheet] for value in row.get(column, "").splitlines())
        panorama = (root / "全景链接清单.txt").read_text(encoding="utf-8-sig")
        assert all(value in panorama for value in ("design_panorama", "厨房", "https://synthetic.example/kitchen", "封面.jpg"))
        pages = len(report.pages)
        rendered = 0
        try:
            import pypdfium2
        except ImportError:
            pass
        else:
            with pypdfium2.PdfDocument(str(root / "项目总报告.pdf")) as viewer:
                for page in viewer:
                    bitmap = page.render(scale=1)
                    try:
                        image = bitmap.to_pil().convert("L")
                        assert image.getextrema()[0] < 100
                        rendered += 1
                    finally:
                        bitmap.close()
                    page.close()
    assert not root.exists()
    print(json.dumps({"records": len(construction), "pdfPages": pages, "rendered": rendered, "extracted": len(names), "temp": temp,
                      "counts": {key: len(rows) for key, rows in tables.items()},
                      "sha256": {key: EXPECTED[key] for key in ("A", "B", "B-prime", "C", "batch-video", "draw_v1", "draw_v2", "pdf_v2")}},
                     ensure_ascii=True))
