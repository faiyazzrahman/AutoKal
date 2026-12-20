"""Bangladesh & international phone normalization and CSV/XLS/XLSX parsing/export engine."""
from __future__ import annotations

import csv
import io
import re
from pathlib import Path
from typing import Any

BD_MOBILE_RE = re.compile(r"^01[3-9]\d{8}$")
INTL_RE = re.compile(r"^\+\d{8,15}$")

VALID_CALL_STATUSES = {
    "Pending",
    "Calling",
    "Interested",
    "Callback",
    "No Answer",
    "Switched Off",
    "Busy",
    "Not Interested",
    "Wrong Number",
    "Admitted",
    "Completed",
}

CSV_EXPORT_HEADERS = [
    "Coaching Center",
    "School",
    "Grade",
    "Group",
    "Source File",
    "Source Row",
    "SL",
    "Name",
    "Number Raw",
    "Number",
    "Number Status",
    "Duplicate Number",
    "Comment",
    "Contact Type",
    "Call Status",
    "Attempts",
]

NAME_ALIASES = ("name", "student name", "full name", "student", "contact name")
NUMBER_ALIASES = (
    "number",
    "phone",
    "phone number",
    "mobile",
    "mobile number",
    "contact",
    "contact number",
    "cell",
    "cell number",
    "whatsapp",
)
NUMBER_RAW_ALIASES = ("number raw", "raw number", "phone raw")
SCHOOL_ALIASES = ("school", "school name", "institution", "college", "school/college")
GRADE_ALIASES = ("grade", "class", "batch", "ssc", "hsc", "level", "year")

CORE_HEADER_KEYWORDS = set(NAME_ALIASES + NUMBER_ALIASES + NUMBER_RAW_ALIASES + SCHOOL_ALIASES + GRADE_ALIASES)


def clean_cell(val: Any) -> str:
    """Convert raw CSV or Excel cell value to a clean string (handling numeric phones like 1824861730.0)."""
    if val is None:
        return ""
    if isinstance(val, bool):
        return "Yes" if val else "No"
    if isinstance(val, int):
        return str(val)
    if isinstance(val, float):
        if val.is_integer():
            return str(int(val))
        return str(val).strip()
    s = str(val).strip()
    # Handle stringified floats from Excel exports like "1824861730.0"
    if re.fullmatch(r"\d+\.0+", s):
        s = s.split(".", 1)[0]
    return s


def normalize_phone(raw_value: str | None, fallback_number: str | None = None) -> tuple[str, str]:
    """Normalize a phone number and determine its Number Status.

    Returns:
        (normalized_number, number_status)
        where number_status is one of: 'Valid', 'Manual Input Needed', 'Missing', 'Invalid'.
    """
    raw = clean_cell(raw_value)
    fallback = clean_cell(fallback_number)
    candidate = fallback if fallback else raw

    if not candidate:
        return "", "Missing"

    upper = candidate.upper()
    if "MANUAL INPUT" in upper or "⚠️" in candidate:
        return "", "Manual Input Needed"

    # Strip spaces, dashes, parentheses, dots, invisible unicode marks
    cleaned = re.sub(r"[\s\-().\u200e\u200f\u202a-\u202e]", "", candidate)

    # Bangladesh normalization
    if cleaned.startswith("+880"):
        local = "0" + cleaned[4:]
    elif cleaned.startswith("880") and len(cleaned) == 13:
        local = "0" + cleaned[3:]
    elif cleaned.startswith("1") and len(cleaned) == 10 and cleaned.isdigit():
        local = "0" + cleaned
    else:
        local = cleaned

    if BD_MOBILE_RE.match(local):
        return local, "Valid"

    if INTL_RE.match(cleaned):
        return cleaned, "Valid"

    digits_only = re.sub(r"\D", "", cleaned)
    if len(digits_only) == 11 and BD_MOBILE_RE.match(digits_only):
        return digits_only, "Valid"
    if len(digits_only) == 10 and digits_only.startswith("1") and BD_MOBILE_RE.match("0" + digits_only):
        return "0" + digits_only, "Valid"

    return cleaned, "Invalid"


def _parse_int(val: Any) -> int | None:
    s = clean_cell(val)
    if not s:
        return None
    try:
        return int(float(s))
    except ValueError:
        return None


def _get_col(
    row: dict[str, str],
    aliases: tuple[str, ...],
    exclude_words: tuple[str, ...] = (),
) -> str:
    lower_map = {k.strip().lower(): clean_cell(v) for k, v in row.items() if k is not None and str(k).strip()}
    for alias in aliases:
        al = alias.lower()
        if al in lower_map:
            return lower_map[al]
    # Safe token fallback (e.g. "Student Mobile Number"), skipping excluded status/flag columns
    for alias in aliases:
        al = alias.lower()
        for k, v in lower_map.items():
            tokens = re.split(r"[\s_\-/]+", k)
            if any(ex in tokens for ex in exclude_words):
                continue
            if al in tokens:
                return v
    return ""


def _find_header_row_index(rows: list[list[Any]]) -> int:
    """Scan up to the first 12 rows to locate the true header row in a sheet."""
    best_idx = 0
    best_score = -1
    for idx, row in enumerate(rows[:12]):
        cells = [clean_cell(c).lower() for c in row if clean_cell(c)]
        if not cells:
            continue
        score = 0
        for cell in cells:
            if cell in CORE_HEADER_KEYWORDS:
                score += 3
            elif any(kw in cell for kw in ("name", "phone", "number", "mobile", "school", "grade", "class")):
                score += 1
        if score > best_score:
            best_score = score
            best_idx = idx
    return best_idx


def _rows_to_dict_rows(rows: list[list[Any]]) -> list[tuple[int, dict[str, str]]]:
    """Convert a 2D sheet matrix into (1-based row number, header->value dict) pairs."""
    if not rows:
        return []
    header_idx = _find_header_row_index(rows)
    raw_headers = [clean_cell(c) for c in rows[header_idx]]
    if not any(raw_headers):
        return []

    dict_rows: list[tuple[int, dict[str, str]]] = []
    for r_offset, data_row in enumerate(rows[header_idx + 1 :], start=header_idx + 2):
        if not any(clean_cell(c) for c in data_row):
            continue
        row_dict: dict[str, str] = {}
        for col_idx, header in enumerate(raw_headers):
            if not header:
                continue
            val = data_row[col_idx] if col_idx < len(data_row) else ""
            # Avoid overwriting a non-empty value if duplicate headers exist
            if header not in row_dict or not row_dict[header]:
                row_dict[header] = clean_cell(val)
        if any(v for v in row_dict.values()):
            dict_rows.append((r_offset, row_dict))
    return dict_rows


def _build_lead_records(
    dict_rows: list[tuple[int, dict[str, str]]],
    *,
    default_source_file: str,
    existing_numbers: set[str],
    only_core_fields: bool,
) -> list[dict[str, Any]]:
    parsed: list[dict[str, Any]] = []
    counts: dict[str, int] = {}

    for row_num, row in dict_rows:
        name = _get_col(row, NAME_ALIASES, exclude_words=("school", "file", "group", "center"))
        number_raw = _get_col(row, NUMBER_RAW_ALIASES)
        number_col = _get_col(row, NUMBER_ALIASES, exclude_words=("status", "duplicate", "raw", "serial", "row"))
        school = _get_col(row, SCHOOL_ALIASES)
        grade = _get_col(row, GRADE_ALIASES)

        # Skip rows that have none of the core fields in core-only mode
        if only_core_fields and not any((name, number_raw, number_col, school, grade)):
            continue

        normalized, computed_status = normalize_phone(number_raw, number_col)

        if only_core_fields:
            number_status = computed_status
            if normalized and number_status == "Valid":
                counts[normalized] = counts.get(normalized, 0) + 1
            parsed.append(
                {
                    "coaching_center": "",
                    "school": school,
                    "grade": grade,
                    "group_name": "",
                    "source_file": "",
                    "source_row": None,
                    "sl": None,
                    "name": name,
                    "number_raw": number_col or number_raw,
                    "number": normalized,
                    "number_status": number_status,
                    "duplicate_number": False,
                    "comment": "",
                    "contact_type": "",
                    "call_status": "Pending",
                    "attempts": 0,
                }
            )
        else:
            raw_status = _get_col(row, ("number status",))
            if computed_status == "Valid":
                number_status = "Valid"
            elif raw_status in {"Manual Input Needed", "Missing", "Invalid"}:
                number_status = raw_status
            else:
                number_status = computed_status

            call_status = _get_col(row, ("call status", "status")) or "Pending"
            if call_status not in VALID_CALL_STATUSES:
                call_status = "Pending"

            attempts = _parse_int(_get_col(row, ("attempts",)))
            if attempts is None or attempts < 0:
                attempts = 0

            source_row = _parse_int(_get_col(row, ("source row",)))
            sl = _parse_int(_get_col(row, ("sl", "serial", "#")))

            if normalized and number_status == "Valid":
                counts[normalized] = counts.get(normalized, 0) + 1

            parsed.append(
                {
                    "coaching_center": _get_col(row, ("coaching center", "coaching", "center")),
                    "school": school,
                    "grade": grade,
                    "group_name": _get_col(row, ("group", "group name", "department")),
                    "source_file": _get_col(row, ("source file",)) or default_source_file,
                    "source_row": source_row if source_row is not None else row_num,
                    "sl": sl,
                    "name": name,
                    "number_raw": number_raw or number_col,
                    "number": normalized,
                    "number_status": number_status,
                    "duplicate_number": False,
                    "comment": _get_col(row, ("comment", "notes", "remark")),
                    "contact_type": _get_col(row, ("contact type", "relation")),
                    "call_status": call_status,
                    "attempts": attempts,
                }
            )

    # Mark duplicates across all parsed rows (all sheets combined) and existing DB numbers
    for item in parsed:
        num = item["number"]
        if num and item["number_status"] == "Valid":
            if counts.get(num, 0) > 1 or num in existing_numbers:
                item["duplicate_number"] = True

    return parsed


def parse_csv_leads(
    csv_text: str,
    default_source_file: str = "",
    existing_numbers: set[str] | None = None,
    only_core_fields: bool = False,
) -> list[dict[str, Any]]:
    """Parse CSV text into lead dicts."""
    existing = set(existing_numbers or set())
    rows = list(csv.reader(io.StringIO(csv_text.lstrip("\ufeff"))))
    dict_rows = _rows_to_dict_rows(rows)
    return _build_lead_records(
        dict_rows,
        default_source_file=default_source_file,
        existing_numbers=existing,
        only_core_fields=only_core_fields,
    )


def parse_spreadsheet_leads(
    file_bytes: bytes,
    filename: str,
    existing_numbers: set[str] | None = None,
    only_core_fields: bool = True,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Parse .csv, .xlsx, .xlsm, or legacy .xls (including all sheets) into lead dicts.

    When only_core_fields=True (default), extracts ONLY Name, Number, School, and Grade
    from every sheet and leaves all other fields blank.

    Returns:
        (leads, sheets_processed)
    """
    existing = set(existing_numbers or set())
    ext = Path(filename or "").suffix.lower()

    if ext == ".csv" or not ext:
        try:
            csv_text = file_bytes.decode("utf-8-sig")
        except UnicodeDecodeError:
            csv_text = file_bytes.decode("latin-1")
        leads = parse_csv_leads(
            csv_text,
            default_source_file=filename,
            existing_numbers=existing,
            only_core_fields=only_core_fields,
        )
        return leads, [Path(filename or "CSV").name]

    all_dict_rows: list[tuple[int, dict[str, str]]] = []
    sheets_processed: list[str] = []

    if ext in (".xlsx", ".xlsm"):
        import openpyxl

        wb = openpyxl.load_workbook(io.BytesIO(file_bytes), read_only=True, data_only=True)
        try:
            for sheet_name in wb.sheetnames:
                ws = wb[sheet_name]
                matrix = [list(r) for r in ws.iter_rows(values_only=True)]
                sheet_rows = _rows_to_dict_rows(matrix)
                if sheet_rows:
                    sheets_processed.append(sheet_name)
                    all_dict_rows.extend(sheet_rows)
        finally:
            wb.close()

    elif ext == ".xls":
        import xlrd

        wb = xlrd.open_workbook(file_contents=file_bytes)
        for sheet in wb.sheets():
            matrix = [
                [sheet.cell_value(r, c) for c in range(sheet.ncols)]
                for r in range(sheet.nrows)
            ]
            sheet_rows = _rows_to_dict_rows(matrix)
            if sheet_rows:
                sheets_processed.append(sheet.name)
                all_dict_rows.extend(sheet_rows)
    else:
        raise ValueError(f"Unsupported file type '{ext}'. Please upload .csv, .xls, or .xlsx.")

    leads = _build_lead_records(
        all_dict_rows,
        default_source_file=filename,
        existing_numbers=existing,
        only_core_fields=only_core_fields,
    )
    return leads, sheets_processed


def _lead_to_export_row(lead: dict[str, Any]) -> list[Any]:
    return [
        lead.get("coaching_center") or "",
        lead.get("school") or "",
        lead.get("grade") or "",
        lead.get("group_name") or "",
        lead.get("source_file") or "",
        "" if lead.get("source_row") is None else lead.get("source_row"),
        "" if lead.get("sl") is None else lead.get("sl"),
        lead.get("name") or "",
        lead.get("number_raw") or "",
        lead.get("number") or "",
        lead.get("number_status") or "",
        "Yes" if lead.get("duplicate_number") else "No",
        lead.get("comment") or "",
        lead.get("contact_type") or "",
        lead.get("call_status") or "Pending",
        lead.get("attempts") or 0,
    ]


def export_leads_to_csv(leads: list[dict[str, Any]]) -> str:
    """Serialize lead records back to the exact Demo csv.csv column structure."""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(CSV_EXPORT_HEADERS)
    for lead in leads:
        writer.writerow(_lead_to_export_row(lead))
    return buf.getvalue()


def export_leads_to_xls(leads: list[dict[str, Any]], sheet_name: str = "Leads") -> bytes:
    """Serialize lead records into a binary Excel 97-2003 (.xls) workbook.

    Phone number columns are formatted as text ('@') so leading zeros (e.g. 01XXXXXXXXX)
    are always preserved when opened in Excel or LibreOffice.
    """
    import xlwt

    wb = xlwt.Workbook(encoding="utf-8")
    safe_sheet = re.sub(r"[\[\]:*?/\\]", "_", (sheet_name or "Leads").strip())[:31] or "Leads"
    ws = wb.add_sheet(safe_sheet)

    header_style = xlwt.easyxf(
        "font: bold on, color black;"
        "pattern: pattern solid, fore_colour gray25;"
        "borders: bottom thin;"
        "align: vert centre, horiz left;"
    )
    text_style = xlwt.easyxf("align: vert centre, horiz left;", num_format_str="@")
    int_style = xlwt.easyxf("align: vert centre, horiz right;", num_format_str="0")

    text_col_indices = {8, 9}  # Number Raw, Number
    int_col_indices = {5, 6, 15}  # Source Row, SL, Attempts

    col_widths = [len(h) for h in CSV_EXPORT_HEADERS]
    for col_idx, header in enumerate(CSV_EXPORT_HEADERS):
        ws.write(0, col_idx, header, header_style)

    # Excel .xls supports up to 65,536 rows (row 0 is header -> max 65,535 data rows)
    for row_idx, lead in enumerate(leads[:65535], start=1):
        row_values = _lead_to_export_row(lead)
        for col_idx, val in enumerate(row_values):
            if col_idx in int_col_indices and isinstance(val, int):
                ws.write(row_idx, col_idx, val, int_style)
                display_len = len(str(val))
            elif col_idx in text_col_indices:
                text_val = str(val)[:32767]
                ws.write(row_idx, col_idx, text_val, text_style)
                display_len = len(text_val)
            else:
                text_val = str(val)[:32767]
                ws.write(row_idx, col_idx, text_val)
                display_len = len(text_val)
            if display_len > col_widths[col_idx]:
                col_widths[col_idx] = min(display_len, 42)

    for col_idx, width in enumerate(col_widths):
        # xlwt column width unit is 1/256th of the width of '0'
        ws.col(col_idx).width = min((width + 3) * 256, 45 * 256)

    ws.set_panes_frozen(True)
    ws.set_horz_split_pos(1)

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
