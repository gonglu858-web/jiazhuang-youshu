"""Render a verified local project snapshot; takes no file paths from business records."""
import base64
import io
import json
import sys
import unicodedata
import zipfile
from xml.sax.saxutils import escape

from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer


def clean(value):
    return ILLEGAL_CHARACTERS_RE.sub("", "" if value is None else str(value))


def pdf(snapshot, font_path):
    pdfmetrics.registerFont(TTFont("ArchiveChinese", font_path))
    styles = {
        "title": ParagraphStyle("Title", fontName="ArchiveChinese", fontSize=20, leading=28,
                                textColor=colors.HexColor("#17365D"), spaceAfter=10),
        "section": ParagraphStyle("Section", fontName="ArchiveChinese", fontSize=14, leading=21,
                                  textColor=colors.HexColor("#17365D"), spaceBefore=12,
                                  spaceAfter=5, keepWithNext=True),
        "body": ParagraphStyle("Body", fontName="ArchiveChinese", fontSize=10, leading=16,
                               wordWrap="CJK", spaceAfter=4),
    }

    def paragraph(value, style="body"):
        return Paragraph(escape(clean(value)).replace("\n", "<br/>"), styles[style])

    out = io.BytesIO()
    project = snapshot["project"]
    doc = SimpleDocTemplate(out, pagesize=A4, title=project["name"] + " 项目总报告",
                            leftMargin=44, rightMargin=44, topMargin=42, bottomMargin=50)
    flow = [paragraph("项目总报告", "title"), paragraph(project["name"], "title"),
            paragraph(f"项目编号 {project['id']} ｜ {project['status']}"),
            paragraph("完工时间 " + (project.get("completedAt") or "—")),
            paragraph("导出时间 " + project["exportedAt"]), Spacer(1, 7)]
    for title, rows in snapshot["summary"]:
        flow.append(paragraph(f"{title}（{len(rows)}）", "section"))
        flow.extend(paragraph(row) for row in (rows or ["已读取，0 条记录"]))

    def footer(canvas, document):
        canvas.setFont("ArchiveChinese", 9)
        canvas.drawRightString(A4[0] - 44, 27, f"第 {document.page} 页")

    doc.build(flow, onFirstPage=footer, onLaterPages=footer)
    return out.getvalue()


def excel(sheets):
    book = Workbook()
    book.remove(book.active)
    for title, rows in sheets.items():
        sheet = book.create_sheet(title)
        for row_index, fields in enumerate(rows, start=1):
            for column, value in enumerate(fields, start=1):
                if isinstance(value, (int, float)):
                    cell = sheet.cell(row_index, column, value)
                else:
                    value = clean(value)
                    if len(value) > 32767:
                        raise ValueError("明细超出 Excel 单元格可保存的长度")
                    cell = sheet.cell(row_index, column, value)
                    cell.data_type = "s"
                if row_index == 1:
                    cell.font = Font(bold=True, color="FFFFFF")
                    cell.fill = PatternFill("solid", fgColor="17365D")
                else:
                    cell.alignment = Alignment(vertical="top", wrap_text=True)
        sheet.freeze_panes = "A2"
        sheet.auto_filter.ref = sheet.dimensions
        for column, header in enumerate(rows[0], start=1):
            sheet.column_dimensions[get_column_letter(column)].width = (
                50 if header in ("包内附件", "说明", "记录内容", "包内路径", "更正前完整影像") else 23
            )
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def pack(snapshot, font_path):
    out = io.BytesIO()
    names = set()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        def add(name, content):
            parts = name.split("/")
            if any(part in ("", ".", "..") or "\\" in part or ":" in part for part in parts):
                raise ValueError("档案路径无效")
            key = unicodedata.normalize("NFC", name).casefold()
            if key in names:
                raise ValueError("档案路径重复")
            names.add(key)
            archive.writestr(name, content)

        add("项目总报告.pdf", pdf(snapshot, font_path))
        add("项目明细.xlsx", excel(snapshot["table"]))
        add("全景链接清单.txt", ("\n".join(snapshot["panorama"]) or "已读取，0 条全景资料").encode("utf-8-sig"))
        for item in snapshot["files"]:
            add(item["path"], base64.b64decode(item["base64"], validate=True))
    return out.getvalue()


if __name__ == "__main__":
    if sys.argv[1] == "--verify":
        # This process reads the ZIP returned to the service, including its compressed data.
        with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
            failed = archive.testzip()
            if failed is not None:
                raise zipfile.BadZipFile(f"CRC mismatch: {failed}")
            json.dump(archive.namelist(), sys.stdout)
    else:
        snapshot = json.load(sys.stdin.buffer)
        sys.stdout.buffer.write(pack(snapshot, sys.argv[1]))
