"""Automated tests for AutoKal backend, phone normalizer, Demo CSV engine, and API."""
from io import BytesIO
from pathlib import Path
import openpyxl
import pytest
import xlrd
from fastapi.testclient import TestClient

from backend.cache import auth_cache, data_cache
from backend.config import BASE_DIR
from backend.main import AuthContext, app, get_auth, sb


@pytest.fixture(autouse=True)
def _reset_caches():
    auth_cache.clear()
    data_cache.clear()
    yield
    auth_cache.clear()
    data_cache.clear()
from backend.phone_utils import (
    CSV_EXPORT_HEADERS,
    export_leads_to_csv,
    export_leads_to_xls,
    normalize_phone,
    parse_csv_leads,
    parse_spreadsheet_leads,
)


def test_normalize_phone_variants():
    assert normalize_phone("+880 1824-861730") == ("01824861730", "Valid")
    assert normalize_phone("8801712345678") == ("01712345678", "Valid")
    assert normalize_phone("1914631054") == ("01914631054", "Valid")
    assert normalize_phone("01626-765909") == ("01626765909", "Valid")
    assert normalize_phone("⚠️ MANUAL INPUT NEEDED") == ("", "Manual Input Needed")
    assert normalize_phone("") == ("", "Missing")
    assert normalize_phone("12345")[1] == "Invalid"
    assert normalize_phone("+14155552671") == ("+14155552671", "Valid")


def test_parse_demo_csv_and_roundtrip_export():
    demo_path = Path(BASE_DIR) / "Demo csv.csv"
    assert demo_path.exists(), "Demo csv.csv should exist in workspace root"

    csv_text = demo_path.read_text(encoding="utf-8-sig")
    leads = parse_csv_leads(csv_text, default_source_file=demo_path.name)

    assert len(leads) == 87
    valid = [r for r in leads if r["number_status"] == "Valid"]
    manual = [r for r in leads if r["number_status"] == "Manual Input Needed"]
    missing = [r for r in leads if r["number_status"] == "Missing"]

    assert len(valid) == 80
    assert len(manual) == 6
    assert len(missing) == 1
    assert leads[0]["name"] == "Chad"
    assert leads[0]["number"] == "01824861730"
    assert leads[0]["coaching_center"] == "Diction Coaching"
    assert leads[0]["school"] == "Police Smrity School"
    assert leads[0]["grade"] == "SSC 27"

    # Duplicate detection against existing set
    leads_with_dupes = parse_csv_leads(
        csv_text,
        default_source_file=demo_path.name,
        existing_numbers={"01824861730"},
    )
    assert leads_with_dupes[0]["duplicate_number"] is True
    assert leads_with_dupes[1]["duplicate_number"] is False

    # Round-trip CSV export matches exact header structure
    exported = export_leads_to_csv(leads)
    first_line = exported.splitlines()[0]
    assert first_line.startswith("Coaching Center,School,Grade,Group,Source File,Source Row,SL,Name,Number Raw,Number,Number Status,Duplicate Number,Comment,Contact Type,Call Status,Attempts")
    assert len(exported.splitlines()) == 88


def test_fastapi_routes_and_auth_guards():
    client = TestClient(app)

    r_health = client.get("/api/health")
    assert r_health.status_code == 200
    body = r_health.json()
    assert body["status"] == "ok"
    assert body["demo_csv_available"] is True
    assert body["apk_download_url"] == "/api/download/apk"

    r_apk = client.get("/api/download/apk", follow_redirects=False)
    assert r_apk.status_code == 302
    assert "AutoKal-Caller-v1.0.3.apk" in r_apk.headers["location"]

    r_index = client.get("/")
    assert r_index.status_code == 200
    assert "AutoKal" in r_index.text
    assert 'id="phone-setup-banner"' not in r_index.text

    # Every sidebar tab must resolve as its own linkable page (openable in a new tab)
    for page_path in ("/dialer", "/phases", "/assign", "/followups", "/analytics", "/team"):
        r_page = client.get(page_path)
        assert r_page.status_code == 200, f"{page_path} failed"
        assert f'href="{page_path}"' in r_page.text

    r_css = client.get("/static/styles.css")
    assert r_css.status_code == 200

    r_js = client.get("/static/app.js")
    assert r_js.status_code == 200

    # Auth guards must reject unauthenticated requests
    assert client.get("/api/leads").status_code == 401
    assert client.get("/api/leads/export-csv").status_code == 401
    assert client.get("/api/leads/export-xls").status_code == 401
    assert client.get("/api/leads/queue-counts").status_code == 401
    assert client.get("/api/devices").status_code == 401
    assert client.get("/api/analytics/summary").status_code == 401
    assert client.get("/api/sync").status_code == 401
    assert client.get("/api/assignments/overview").status_code == 401
    assert client.post("/api/assignments/preview", json={}).status_code == 401
    assert client.post("/api/assignments/distribute", json={"mode": "even_split"}).status_code == 401
    assert client.post("/api/assignments/reclaim", json={"from_user_id": "u1"}).status_code == 401
    assert client.get("/api/phases").status_code == 401
    assert client.post("/api/phases", json={"name": "Phase 2"}).status_code == 401
    assert client.post("/api/phases/preview-enroll", json={}).status_code == 401
    assert client.post("/api/phases/1/enroll", json={}).status_code == 401
    assert client.get("/api/leads/1/phases").status_code == 401

    # Verify new Multi-Phase, Glass UI, Theme Toggle & Smart Assign UI hooks are served
    assert "view-assign" in r_index.text
    assert "view-phases" in r_index.text
    assert "dialer-phase-pills" in r_index.text
    assert "modal-enroll-phase" in r_index.text
    assert "theme-toggle" in r_index.text
    assert 'data-theme="light"' in r_index.text
    assert "queue-pills" in r_index.text
    assert "btn-export-xls" in r_index.text
    assert "btn-bulk-export-xls" in r_index.text
    assert "backdrop-filter" in r_css.text
    assert "theme-transitioning" in r_css.text
    assert "/api/phases" in r_js.text
    assert "/api/assignments/overview" in r_js.text
    assert "/api/assignments/distribute" in r_js.text
    assert "/api/leads/export-xls" in r_js.text

    # Verify Vercel native FastAPI entrypoint imports cleanly
    from main import app as vercel_app
    assert vercel_app is app


def test_queue_and_assignment_filter_builders():
    from backend.main import (
        COMPLETED_STATUSES,
        TO_CALL_STATUSES,
        _build_assignment_filter_params,
        _build_lead_filter_params,
    )
    from backend.schemas import AssignmentFilter

    assert set(TO_CALL_STATUSES) == {"Pending", "Calling"}
    assert {"No Answer", "Switched Off", "Busy", "Interested", "Admitted", "Not Interested", "Wrong Number", "Completed"}.issubset(
        set(COMPLETED_STATUSES)
    )

    p_to_call = dict(_build_lead_filter_params(queue_filter="to_call"))
    assert p_to_call["number_status"] == "eq.Valid"
    assert "Pending" in p_to_call["call_status"]
    assert "Calling" in p_to_call["call_status"]
    assert "No Answer" not in p_to_call["call_status"]
    assert "Callback" not in p_to_call["call_status"]
    assert "Switched Off" not in p_to_call["call_status"]
    assert "Busy" not in p_to_call["call_status"]

    p_done = dict(_build_lead_filter_params(queue_filter="completed"))
    assert "No Answer" in p_done["call_status"]
    assert "Switched Off" in p_done["call_status"]
    assert "Busy" in p_done["call_status"]
    assert "Interested" in p_done["call_status"]
    assert "Callback" not in p_done["call_status"]

    # Combining callbacks + search uses PostgREST and=(...) cleanly without key collision
    p_combo = _build_lead_filter_params(queue_filter="callbacks", search="Rahim")
    keys = [k for k, _ in p_combo]
    assert "and" in keys
    assert "or" not in keys

    af = AssignmentFilter(scope="unassigned", school="Ideal", valid_only=True, pending_only=True)
    p_assign = dict(_build_assignment_filter_params(af))
    assert p_assign["assigned_to"] == "is.null"
    assert p_assign["school"] == "eq.Ideal"
    assert p_assign["number_status"] == "eq.Valid"
    assert "Pending" in p_assign["call_status"]


def test_multisheet_xlsx_and_core_only_blank_fields():
    wb = openpyxl.Workbook()

    # Sheet 1: has banner title row + extra columns that must be left blank + Excel float phone
    ws1 = wb.active
    ws1.title = "SSC 27 Batch A"
    ws1.append(["Diction Coaching Marketing Sheet"])
    ws1.append(["Coaching Center", "SL", "Student Name", "Mobile", "School", "Class", "Group", "Comment"])
    ws1.append(["Diction Coaching", 1, "Rahim", 1824861730.0, "Police Smrity School", "SSC 27", "Science", "Old note"])
    ws1.append(["Diction Coaching", 2, "Karim", "+880 1711-223344", "Viqarunnisa", "SSC 27", "Commerce", "Ignore me"])

    # Sheet 2: different header order + duplicate number from Sheet 1 + missing number
    ws2 = wb.create_sheet("HSC 26 Batch B")
    ws2.append(["Name", "Phone Number", "Institution", "Grade", "Contact Type"])
    ws2.append(["Nabila", "01824861730", "Notre Dame", "HSC 26", "Father"])
    ws2.append(["NoPhone", "", "Ideal School", "HSC 26", "Student"])

    # Sheet 3: empty sheet (should be gracefully skipped)
    wb.create_sheet("Empty Sheet")

    buf = BytesIO()
    wb.save(buf)
    xlsx_bytes = buf.getvalue()

    leads, sheets = parse_spreadsheet_leads(xlsx_bytes, "multi_batch.xlsx", only_core_fields=True)
    assert sheets == ["SSC 27 Batch A", "HSC 26 Batch B"]
    assert len(leads) == 4

    # Verify ONLY Name, Number, School, Grade are kept and all other fields are blank
    r0 = leads[0]
    assert r0["name"] == "Rahim"
    assert r0["number"] == "01824861730"
    assert r0["number_status"] == "Valid"
    assert r0["school"] == "Police Smrity School"
    assert r0["grade"] == "SSC 27"
    assert r0["duplicate_number"] is True  # duplicated across Sheet 1 & Sheet 2!
    assert r0["coaching_center"] == ""
    assert r0["group_name"] == ""
    assert r0["comment"] == ""
    assert r0["contact_type"] == ""
    assert r0["source_file"] == ""
    assert r0["sl"] is None
    assert r0["call_status"] == "Pending"
    assert r0["attempts"] == 0

    r2 = leads[2]
    assert r2["name"] == "Nabila"
    assert r2["number"] == "01824861730"
    assert r2["school"] == "Notre Dame"
    assert r2["grade"] == "HSC 26"
    assert r2["duplicate_number"] is True
    assert r2["contact_type"] == ""

    r3 = leads[3]
    assert r3["name"] == "NoPhone"
    assert r3["number"] == ""
    assert r3["number_status"] == "Missing"

    # Also test Demo csv.csv in core-only mode leaves Coaching Center / Group / Source File blank
    demo_bytes = (Path(BASE_DIR) / "Demo csv.csv").read_bytes()
    csv_leads, csv_sheets = parse_spreadsheet_leads(demo_bytes, "Demo csv.csv", only_core_fields=True)
    assert len(csv_leads) == 87
    assert csv_leads[0]["name"] == "Chad"
    assert csv_leads[0]["number"] == "01824861730"
    assert csv_leads[0]["school"] == "Police Smrity School"
    assert csv_leads[0]["grade"] == "SSC 27"
    assert csv_leads[0]["coaching_center"] == ""
    assert csv_leads[0]["group_name"] == ""
    assert csv_leads[0]["source_file"] == ""
    assert csv_leads[0]["sl"] is None
    # Verify Manual Input Needed row still classified accurately without matching Number Status column
    manual_rows = [l for l in csv_leads if l["number_status"] == "Manual Input Needed"]
    assert len(manual_rows) == 6


def test_export_leads_to_xls_and_roundtrip():
    demo_path = Path(BASE_DIR) / "Demo csv.csv"
    csv_text = demo_path.read_text(encoding="utf-8-sig")
    leads = parse_csv_leads(csv_text, default_source_file=demo_path.name)

    xls_bytes = export_leads_to_xls(leads)
    # OLE2 Compound Document header for genuine .xls (BIFF8) files
    assert xls_bytes[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"

    wb = xlrd.open_workbook(file_contents=xls_bytes)
    assert wb.sheet_names() == ["Leads"]
    sheet = wb.sheet_by_index(0)
    assert sheet.nrows == 88  # 1 header + 87 leads
    assert [sheet.cell_value(0, c) for c in range(sheet.ncols)] == CSV_EXPORT_HEADERS

    # Phone number must be stored as text to preserve leading zero
    assert sheet.cell_type(1, 9) == xlrd.XL_CELL_TEXT
    assert sheet.cell_value(1, 7) == "Chad"
    assert sheet.cell_value(1, 9) == "01824861730"

    # Full round-trip back through parse_spreadsheet_leads (.xls path)
    reparsed, sheets = parse_spreadsheet_leads(xls_bytes, "autokal_export.xls", only_core_fields=False)
    assert sheets == ["Leads"]
    assert len(reparsed) == 87
    assert reparsed[0]["name"] == "Chad"
    assert reparsed[0]["number"] == "01824861730"
    assert reparsed[0]["number_status"] == "Valid"
    assert reparsed[0]["school"] == "Police Smrity School"


def test_export_xls_endpoint(monkeypatch):
    sample_leads = [
        {
            "id": 10,
            "coaching_center": "Diction Coaching",
            "school": "Police Smrity School",
            "grade": "SSC 27",
            "group_name": "Science",
            "source_file": "Demo csv.csv",
            "source_row": 2,
            "sl": 1,
            "name": "Chad",
            "number_raw": "+880 1824-861730",
            "number": "01824861730",
            "number_status": "Valid",
            "duplicate_number": False,
            "comment": "Interested in batch",
            "contact_type": "Student",
            "call_status": "Interested",
            "attempts": 2,
        }
    ]
    captured_params = {}

    async def fake_select(token, table, params, with_count=False):
        captured_params["table"] = table
        captured_params["params"] = list(params) if isinstance(params, list) else params
        return sample_leads, len(sample_leads)

    monkeypatch.setattr(sb, "select", fake_select)
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="test-token",
        user_id="user-1",
        email="admin@example.com",
        profile={"id": "user-1", "role": "admin"},
    )
    try:
        client = TestClient(app)

        # Filtered export
        resp = client.get("/api/leads/export-xls?school=Police+Smrity+School")
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith("application/vnd.ms-excel")
        assert "autokal_leads_export.xls" in resp.headers["content-disposition"]
        assert resp.content[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"

        wb = xlrd.open_workbook(file_contents=resp.content)
        ws = wb.sheet_by_index(0)
        assert ws.nrows == 2
        assert ws.cell_value(1, 7) == "Chad"
        assert ws.cell_value(1, 9) == "01824861730"
        assert ("school", "eq.Police Smrity School") in captured_params["params"]

        # Selected lead_ids export
        resp_sel = client.get("/api/leads/export-xls?lead_ids=10,20")
        assert resp_sel.status_code == 200
        assert ("id", "in.(10,20)") in captured_params["params"]

        # Invalid lead_ids rejected
        resp_bad = client.get("/api/leads/export-xls?lead_ids=abc")
        assert resp_bad.status_code == 400
    finally:
        app.dependency_overrides.pop(get_auth, None)


def test_multiphase_preview_enroll_and_dnc_protection(monkeypatch):
    """Verify multi-phase candidate filtering, DNC exclusion, duplicate skip, and phase-lead merging."""
    async def fake_select(token, table, params, with_count=False):
        if table == "phase_leads":
            p_dict = dict(params) if isinstance(params, list) else params
            # Target exclusion lookup (phase 2 already has lead 1)
            if p_dict.get("phase_id") == "eq.2" and p_dict.get("select") == "lead_id":
                return [{"lead_id": 1}], 1
            # Source phase 1 rows
            if p_dict.get("phase_id") == "eq.1":
                return [
                    {"id": 101, "phase_id": 1, "lead_id": 1, "assigned_to": "u1", "call_status": "Interested", "attempts": 1, "comment": "P1 note", "lead": {"id": 1, "name": "Already Enrolled", "school": "Girls Ideal", "grade": "Class 8", "number_status": "Valid", "call_status": "Interested"}},
                    {"id": 102, "phase_id": 1, "lead_id": 2, "assigned_to": "u1", "call_status": "Interested", "attempts": 1, "comment": "Wants demo", "lead": {"id": 2, "name": "Afrin", "school": "Girls Ideal", "grade": "Class 8", "number_status": "Valid", "call_status": "Interested"}},
                    {"id": 103, "phase_id": 1, "lead_id": 3, "assigned_to": "u2", "call_status": "Admitted", "attempts": 2, "comment": "Paid", "lead": {"id": 3, "name": "Admitted Student", "school": "Girls Ideal", "grade": "Class 8", "number_status": "Valid", "call_status": "Admitted"}},
                    {"id": 104, "phase_id": 1, "lead_id": 4, "assigned_to": "u2", "call_status": "Wrong Number", "attempts": 1, "comment": "Wrong", "lead": {"id": 4, "name": "Wrong Num", "school": "Girls Ideal", "grade": "Class 8", "number_status": "Valid", "call_status": "Wrong Number"}},
                    {"id": 106, "phase_id": 1, "lead_id": 6, "assigned_to": "u2", "call_status": "Switched Off", "attempts": 1, "comment": "Off", "lead": {"id": 6, "name": "Switched Off Lead", "school": "Girls Ideal", "grade": "Class 8", "number_status": "Valid", "call_status": "Switched Off"}},
                    {"id": 107, "phase_id": 1, "lead_id": 7, "assigned_to": "u2", "call_status": "Not Interested", "attempts": 1, "comment": "No", "lead": {"id": 7, "name": "Not Interested Lead", "school": "Girls Ideal", "grade": "Class 8", "number_status": "Valid", "call_status": "Not Interested"}},
                    {"id": 105, "phase_id": 1, "lead_id": 5, "assigned_to": None, "call_status": "Callback", "attempts": 1, "comment": "Call Friday", "lead": {"id": 5, "name": "Nusrat", "school": "Monipur School", "grade": "Class 9", "number_status": "Valid", "call_status": "Callback"}},
                ], 7
            # Prior DNC phase_leads lookup
            if "call_status" in p_dict and p_dict.get("select") == "lead_id":
                return [{"lead_id": 3}, {"lead_id": 4}, {"lead_id": 6}, {"lead_id": 7}], 4
        return [], 0

    inserted_batches = []

    async def fake_insert(token, table, rows, chunk_size=200):
        batch = rows if isinstance(rows, list) else [rows]
        inserted_batches.append((table, batch))
        return [{"id": 500 + i, **r} for i, r in enumerate(batch)]

    monkeypatch.setattr(sb, "select", fake_select)
    monkeypatch.setattr(sb, "insert", fake_insert)
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="test-token",
        user_id="admin-1",
        email="admin@example.com",
        profile={"id": "admin-1", "role": "admin"},
    )
    try:
        client = TestClient(app)

        # Preview promoting from Phase 1 into Phase 2 with NO status filter (All Eligible)
        # must auto-skip Admitted (3), Wrong Number (4), Switched Off (6), Not Interested (7), and already-enrolled (1)!
        r_prev_all = client.post(
            "/api/phases/preview-enroll",
            json={
                "source_phase_id": 1,
                "exclude_phase_id": 2,
                "call_statuses": [],
                "valid_only": True,
                "exclude_dnc": True,
            },
        )
        assert r_prev_all.status_code == 200
        assert r_prev_all.json()["matching_count"] == 2  # Leads 2 & 5 only

        # Preview promoting from Phase 1 into Phase 2 (should exclude lead 1 already in phase 2, and leads 3, 4, 6, 7 DNC!)
        r_prev = client.post(
            "/api/phases/preview-enroll",
            json={
                "source_phase_id": 1,
                "exclude_phase_id": 2,
                "call_statuses": ["Interested", "Callback"],
                "valid_only": True,
                "exclude_dnc": True,
            },
        )
        assert r_prev.status_code == 200
        prev_data = r_prev.json()
        assert prev_data["matching_count"] == 2  # Leads 2 & 5 only
        assert prev_data["already_enrolled_excluded"] == 1  # Lead 1 skipped

        # Enroll into Phase 2 preserving previous caller assignment
        r_enr = client.post(
            "/api/phases/2/enroll",
            json={
                "source_phase_id": 1,
                "call_statuses": ["Interested", "Callback"],
                "valid_only": True,
                "exclude_dnc": True,
                "assign_mode": "keep",
            },
        )
        assert r_enr.status_code == 200
        assert r_enr.json()["enrolled"] == 2
        assert r_enr.json()["already_enrolled_excluded"] == 1
        assert inserted_batches[0][0] == "phase_leads"
        enrolled_rows = inserted_batches[0][1]
        assert [r["lead_id"] for r in enrolled_rows] == [2, 5]
        assert all(r["call_status"] == "Pending" and r["attempts"] == 0 for r in enrolled_rows)
        assert enrolled_rows[0]["assigned_to"] == "u1"
        assert enrolled_rows[1]["assigned_to"] is None

        # Phase-scoped GET /api/leads?phase_id=1 merges phase_leads state cleanly
        r_leads = client.get("/api/leads?phase_id=1&search=Afrin")
        assert r_leads.status_code == 200
        ldata = r_leads.json()
        assert ldata["total"] == 1
        assert ldata["leads"][0]["name"] == "Afrin"
        assert ldata["leads"][0]["phase_id"] == 1
        assert ldata["leads"][0]["phase_lead_id"] == 102
        assert ldata["leads"][0]["comment"] == "Wants demo"
    finally:
        app.dependency_overrides.pop(get_auth, None)


def test_postgrest_1000_row_pagination_cap_fixed(monkeypatch):
    """Verify select_all & select auto-paginate past Supabase PostgREST's 1,000-row response cap."""
    total_dataset = [
        {
            "id": i,
            "assigned_to": None,
            "number_status": "Valid",
            "call_status": "Pending",
            "next_followup_at": None,
            "last_called_at": None,
        }
        for i in range(1, 2351)  # 2,350 leads (> 2 full 1,000-row PostgREST pages)
    ]
    page_calls = []

    async def fake_select_page(token, table, params=None, with_count=False):
        p = dict(params) if isinstance(params, list) else (params or {})
        lim = min(1000, int(p.get("limit", 1000)))  # simulate PostgREST server-side 1,000 cap
        off = int(p.get("offset", 0))
        page_calls.append((table, lim, off, p.get("order")))
        sliced = total_dataset[off : off + lim]
        return sliced, (len(total_dataset) if with_count else None)

    monkeypatch.setattr(sb, "_select_page", fake_select_page)
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="test-token",
        user_id="admin-1",
        email="admin@example.com",
        profile={"id": "admin-1", "role": "admin"},
    )
    try:
        client = TestClient(app)
        resp = client.get("/api/leads/queue-counts")
        assert resp.status_code == 200
        body = resp.json()
        assert body["all"] == 2350
        assert body["to_call"] == 2350
        assert body["unassigned_total"] == 2350
        # Confirm 3 deterministic pages were fetched (0, 1000, 2000) with order=id.asc
        assert len(page_calls) == 3
        assert [c[2] for c in page_calls] == [0, 1000, 2000]
        assert all(c[3] == "id.asc" for c in page_calls)
    finally:
        app.dependency_overrides.pop(get_auth, None)


def test_phase2_handoff_previous_status_notes_and_prev_filter(monkeypatch):
    """Verify Phase 2 receives Phase 1 status & notes in previous_phases and supports prev_status filter."""
    async def fake_select(token, table, params=None, with_count=False):
        p = dict(params) if isinstance(params, list) else (params or {})
        if table == "phase_leads" and p.get("phase_id") == "eq.2":
            return [
                {"id": 201, "phase_id": 2, "lead_id": 10, "assigned_to": None, "call_status": "Pending", "attempts": 0, "comment": "", "lead": {"id": 10, "name": "Fayaaz", "school": "Girls Ideal", "grade": "Class 8", "number": "01711111111", "number_status": "Valid", "call_status": "Interested", "comment": "highly interested"}},
                {"id": 202, "phase_id": 2, "lead_id": 11, "assigned_to": None, "call_status": "Callback", "attempts": 1, "comment": "Call at 5 PM", "lead": {"id": 11, "name": "Ayan", "school": "Monipur School", "grade": "Class 9", "number": "01722222222", "number_status": "Valid", "call_status": "Busy", "comment": "call cut"}},
            ], 2
        if table == "phase_leads" and "lead_id" in p:
            return [
                {"id": 101, "phase_id": 1, "lead_id": 10, "call_status": "Interested", "attempts": 1, "comment": "highly interested", "last_called_at": None, "phase": {"id": 1, "name": "Phase 1", "phase_number": 1, "color": "#0ea5e9", "status": "completed"}},
                {"id": 201, "phase_id": 2, "lead_id": 10, "call_status": "Pending", "attempts": 0, "comment": "", "last_called_at": None, "phase": {"id": 2, "name": "Phase 2 follow up", "phase_number": 2, "color": "#10b981", "status": "active"}},
                {"id": 102, "phase_id": 1, "lead_id": 11, "call_status": "Busy", "attempts": 1, "comment": "call cut", "last_called_at": None, "phase": {"id": 1, "name": "Phase 1", "phase_number": 1, "color": "#0ea5e9", "status": "completed"}},
                {"id": 202, "phase_id": 2, "lead_id": 11, "call_status": "Callback", "attempts": 1, "comment": "Call at 5 PM", "last_called_at": None, "phase": {"id": 2, "name": "Phase 2 follow up", "phase_number": 2, "color": "#10b981", "status": "active"}},
            ], 4
        return [], 0

    monkeypatch.setattr(sb, "select", fake_select)
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="test-token",
        user_id="admin-1",
        email="admin@example.com",
        profile={"id": "admin-1", "role": "admin"},
    )
    try:
        client = TestClient(app)

        # Phase 2 list includes previous_phases from Phase 1 alongside Phase 2's own status & note
        r = client.get("/api/leads?phase_id=2")
        assert r.status_code == 200
        leads = r.json()["leads"]
        assert len(leads) == 2
        assert leads[0]["call_status"] == "Pending"
        assert leads[0]["previous_phases"][0]["phase_number"] == 1
        assert leads[0]["previous_phases"][0]["call_status"] == "Interested"
        assert leads[0]["previous_phases"][0]["comment"] == "highly interested"
        assert leads[1]["call_status"] == "Callback"
        assert leads[1]["comment"] == "Call at 5 PM"
        assert leads[1]["previous_phases"][0]["call_status"] == "Busy"
        assert leads[1]["previous_phases"][0]["comment"] == "call cut"

        # Filtering Phase 2 by previous phase status = Interested returns only Fayaaz
        r_f = client.get("/api/leads?phase_id=2&prev_status=Interested")
        assert r_f.status_code == 200
        assert r_f.json()["total"] == 1
        assert r_f.json()["leads"][0]["name"] == "Fayaaz"

        # Searching Phase 2 matches Phase 1 notes ("call cut")
        r_s = client.get("/api/leads?phase_id=2&search=call+cut")
        assert r_s.status_code == 200
        assert r_s.json()["total"] == 1
        assert r_s.json()["leads"][0]["name"] == "Ayan"
    finally:
        app.dependency_overrides.pop(get_auth, None)


def test_caller_sees_previous_phase_responses_and_strict_queue_scope(monkeypatch):
    """Verify non-admin callers get strict queue scoping AND full prior-phase responses/notes."""
    captured = []

    async def fake_select(token, table, params=None, with_count=False):
        p = dict(params) if isinstance(params, list) else (params or {})
        captured.append((table, dict(p)))
        if table == "call_phases":
            return [
                {"id": 1, "name": "Phase 1", "phase_number": 1, "status": "completed", "color": "#0ea5e9"},
                {"id": 3, "name": "Phase 2", "phase_number": 2, "status": "active", "color": "#10b981"},
            ], 2
        if table == "phase_leads" and p.get("phase_id") == "eq.3":
            # Only caller's assigned row in Phase 2
            return [
                {"id": 301, "phase_id": 3, "lead_id": 10, "assigned_to": "caller-1", "call_status": "Pending", "attempts": 0, "comment": "", "lead": {"id": 10, "name": "Fayaaz", "school": "Girls Ideal", "grade": "Class 8", "number": "01711111111", "number_status": "Valid", "call_status": "Interested", "comment": "++"}},
            ], 1
        if table == "phase_leads" and "lead_id" in p:
            # History query returns BOTH Phase 1 (assigned to admin) and Phase 2 (assigned to caller-1)
            return [
                {"id": 101, "phase_id": 1, "lead_id": 10, "assigned_to": "admin-1", "call_status": "Interested", "attempts": 1, "comment": "wants evening batch", "last_called_at": None, "phase": {"id": 1, "name": "Phase 1", "phase_number": 1, "color": "#0ea5e9", "status": "completed"}},
                {"id": 301, "phase_id": 3, "lead_id": 10, "assigned_to": "caller-1", "call_status": "Pending", "attempts": 0, "comment": "", "last_called_at": None, "phase": {"id": 3, "name": "Phase 2", "phase_number": 2, "color": "#10b981", "status": "active"}},
            ], 2
        if table == "phase_leads":
            return [
                {"phase_id": 3, "assigned_to": "caller-1", "call_status": "Pending", "attempts": 0, "next_followup_at": None, "lead": {"number_status": "Valid"}},
            ], 1
        return [], 0

    monkeypatch.setattr(sb, "select", fake_select)
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="caller-token",
        user_id="caller-1",
        email="caller@example.com",
        profile={"id": "caller-1", "role": "caller"},
    )
    try:
        client = TestClient(app)

        # 1. Caller's /api/phases filters phase_leads by assigned_to = caller-1
        r_ph = client.get("/api/phases")
        assert r_ph.status_code == 200
        assert any(t == "phase_leads" and p.get("assigned_to") == "eq.caller-1" for t, p in captured)

        # 2. Caller's Phase 2 leads query enforces assigned_to = caller-1 AND still attaches Phase 1 previous response!
        r_leads = client.get("/api/leads?phase_id=3")
        assert r_leads.status_code == 200
        leads = r_leads.json()["leads"]
        assert len(leads) == 1
        assert leads[0]["call_status"] == "Pending"
        assert len(leads[0]["previous_phases"]) == 1
        assert leads[0]["previous_phases"][0]["call_status"] == "Interested"
        assert leads[0]["previous_phases"][0]["comment"] == "wants evening batch"

        # 3. Verify dynamic ratio controls exist in served HTML/CSS
        html = client.get("/").text
        css = client.get("/static/styles.css").text
        assert "btn-sidebar-toggle" in html
        assert "dialer-resizer" in html
        assert "mobile-pane-tabs" in html
        assert "max-aspect-ratio" in css
        assert "btn-script-note" in html
        assert "script-popup" in html
    finally:
        app.dependency_overrides.pop(get_auth, None)


def test_script_notes_admin_push_and_caller_read(monkeypatch):
    """Verify admins can push script notes and callers can read them (but cannot push)."""
    store = []

    async def fake_select(token, table, params=None, with_count=False):
        if table == "script_notes":
            return list(store), len(store)
        return [], 0

    async def fake_insert(token, table, rows, chunk_size=200):
        row = rows[0] if isinstance(rows, list) else rows
        saved = {"id": 1, "updated_at": "2026-12-31T05:20:00+00:00", **row}
        store.append(saved)
        return [saved]

    monkeypatch.setattr(sb, "select", fake_select)
    monkeypatch.setattr(sb, "insert", fake_insert)

    client = TestClient(app)
    assert client.get("/api/scripts").status_code == 401
    assert client.post("/api/scripts", json={"title": "Test", "content": "Hi"}).status_code == 401

    # Admin pushes a script note
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="admin-tok", user_id="admin-1", email="admin@example.com",
        profile={"id": "admin-1", "role": "admin"},
    )
    try:
        r_push = client.post("/api/scripts", json={"title": "Phase 2 Pitch", "content": "Hello from Diction Coaching!"})
        assert r_push.status_code == 200
        assert r_push.json()["script"]["title"] == "Phase 2 Pitch"
        assert r_push.json()["script"]["content"] == "Hello from Diction Coaching!"
    finally:
        app.dependency_overrides.pop(get_auth, None)

    # Caller can read pushed script, but gets 403 if trying to push
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="caller-tok", user_id="caller-1", email="caller@example.com",
        profile={"id": "caller-1", "role": "caller"},
    )
    try:
        r_get = client.get("/api/scripts")
        assert r_get.status_code == 200
        assert r_get.json()["scripts"][0]["content"] == "Hello from Diction Coaching!"
        assert r_get.json()["is_admin"] is False

        r_forbid = client.post("/api/scripts", json={"title": "Hack", "content": "Nope"})
        assert r_forbid.status_code == 403
    finally:
        app.dependency_overrides.pop(get_auth, None)


def test_to_call_queue_excludes_prior_phase_dnc_statuses(monkeypatch):
    """Verify Phase 2 To-Call list & queue-counts exclude Not Interested, Switched Off, Wrong Number, and Admitted from Phase 1."""
    async def fake_select(token, table, params=None, with_count=False):
        p = dict(params) if isinstance(params, list) else (params or {})
        if table == "call_phases":
            return [
                {"id": 1, "name": "Phase 1", "phase_number": 1},
                {"id": 2, "name": "Phase 2", "phase_number": 2},
            ], 2
        if table == "phase_leads" and p.get("phase_id") == "in.(1)":
            # Leads 20 (Not Interested), 21 (Switched Off), 22 (Wrong Number) hit DNC in Phase 1
            return [{"lead_id": 20}, {"lead_id": 21}, {"lead_id": 22}], 3
        if table == "phase_leads" and p.get("phase_id") == "eq.2":
            return [
                {"id": 200, "phase_id": 2, "lead_id": 19, "assigned_to": None, "call_status": "Pending", "attempts": 0, "comment": "", "lead": {"id": 19, "name": "Good Lead", "number": "01700000001", "number_status": "Valid", "call_status": "Interested"}},
                {"id": 201, "phase_id": 2, "lead_id": 20, "assigned_to": None, "call_status": "Pending", "attempts": 0, "comment": "", "lead": {"id": 20, "name": "Not Int Lead", "number": "01700000002", "number_status": "Valid", "call_status": "Not Interested"}},
                {"id": 202, "phase_id": 2, "lead_id": 21, "assigned_to": None, "call_status": "Pending", "attempts": 0, "comment": "", "lead": {"id": 21, "name": "Off Lead", "number": "01700000003", "number_status": "Valid", "call_status": "Switched Off"}},
                {"id": 203, "phase_id": 2, "lead_id": 22, "assigned_to": None, "call_status": "Pending", "attempts": 0, "comment": "", "lead": {"id": 22, "name": "Wrong Lead", "number": "01700000004", "number_status": "Valid", "call_status": "Wrong Number"}},
            ], 4
        return [], 0

    monkeypatch.setattr(sb, "select", fake_select)
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="admin-tok", user_id="admin-1", email="admin@example.com",
        profile={"id": "admin-1", "role": "admin"},
    )
    try:
        client = TestClient(app)

        r_list = client.get("/api/leads?phase_id=2&queue_filter=to_call")
        assert r_list.status_code == 200
        assert r_list.json()["total"] == 1
        assert [l["name"] for l in r_list.json()["leads"]] == ["Good Lead"]

        r_cnt = client.get("/api/leads/queue-counts?phase_id=2")
        assert r_cnt.status_code == 200
        assert r_cnt.json()["to_call"] == 1
        assert r_cnt.json()["all"] == 4
    finally:
        app.dependency_overrides.pop(get_auth, None)


def test_remove_team_member_guards_and_rpc(monkeypatch):
    """Verify only admins can remove other team accounts, self-delete is blocked, and RPC is invoked."""
    rpc_calls = []

    async def fake_rpc(token, fn_name, payload=None):
        rpc_calls.append((fn_name, payload))
        return {
            "removed": True,
            "member_id": payload["p_member_id"],
            "email": "oldcaller@example.com",
            "unassigned_leads": 2,
            "unassigned_phase_leads": 15,
            "removed_devices": 1,
        }

    monkeypatch.setattr(sb, "rpc", fake_rpc)
    client = TestClient(app)

    # Unauthenticated -> 401
    assert client.delete("/api/team/user-2").status_code == 401

    # Caller -> 403
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="caller-tok", user_id="caller-1", email="caller@example.com",
        profile={"id": "caller-1", "role": "caller"},
    )
    try:
        assert client.delete("/api/team/user-2").status_code == 403
    finally:
        app.dependency_overrides.pop(get_auth, None)

    # Admin self-delete -> 400, removing other member -> 200
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="admin-tok", user_id="admin-1", email="admin@example.com",
        profile={"id": "admin-1", "role": "admin"},
    )
    try:
        assert client.delete("/api/team/admin-1").status_code == 400
        r_ok = client.delete("/api/team/user-2")
        assert r_ok.status_code == 200
        assert r_ok.json()["removed"] is True
        assert r_ok.json()["unassigned_phase_leads"] == 15
        assert rpc_calls == [("remove_team_member", {"p_member_id": "user-2"})]
    finally:
        app.dependency_overrides.pop(get_auth, None)


def test_caching_gzip_sw_and_bootstrap_endpoint(monkeypatch):
    """Verify Service Worker, Cache-Control headers, GZip, /api/bootstrap, and cache invalidation on writes."""
    select_calls = 0

    async def fake_select(token, table, params=None, with_count=False):
        nonlocal select_calls
        select_calls += 1
        if table == "profiles":
            return [{"id": "admin-1", "full_name": "Admin", "email": "admin@example.com", "role": "admin"}], 1
        if table == "call_phases":
            return [{"id": 1, "name": "Phase 1", "phase_number": 1, "status": "active", "color": "#4f46e5"}], 1
        if table == "script_notes":
            return [{"id": 1, "title": "Main Script", "content": "Hello!", "phase_id": None, "updated_at": "2026-12-31T10:00:00Z"}], 1
        return [], 0

    async def fake_insert(token, table, rows, chunk_size=200):
        row = rows[0] if isinstance(rows, list) else rows
        return [{"id": 2, "updated_at": "2026-12-31T11:00:00Z", **row}]

    async def fake_update(token, table, filters, values):
        return [{"id": 1, "updated_at": "2026-12-31T11:00:00Z", **values}]

    monkeypatch.setattr(sb, "select", fake_select)
    monkeypatch.setattr(sb, "insert", fake_insert)
    monkeypatch.setattr(sb, "update", fake_update)

    client = TestClient(app)

    # 1. Service Worker & static asset Cache-Control headers + GZip
    r_sw = client.get("/sw.js")
    assert r_sw.status_code == 200
    assert r_sw.headers.get("service-worker-allowed") == "/"
    assert "no-cache" in r_sw.headers.get("cache-control", "")

    r_css = client.get("/static/styles.css", headers={"Accept-Encoding": "gzip"})
    assert r_css.status_code == 200
    assert "stale-while-revalidate" in r_css.headers.get("cache-control", "")
    assert r_css.headers.get("content-encoding") == "gzip"

    # 2. /api/bootstrap auth guard & single-roundtrip payload
    assert client.get("/api/bootstrap").status_code == 401
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="admin-tok", user_id="admin-1", email="admin@example.com",
        profile={"id": "admin-1", "full_name": "Admin", "role": "admin"},
    )
    try:
        r_boot = client.get("/api/bootstrap")
        assert r_boot.status_code == 200
        b = r_boot.json()
        assert b["me"]["user_id"] == "admin-1"
        assert len(b["phases"]) == 1
        assert len(b["scripts"]) == 1
        assert "queue_counts" in b
        assert "leads_page" in b

        # 3. Micro-cache serves repeat /api/team with ZERO extra Supabase queries
        calls_before = select_calls
        r_t1 = client.get("/api/team")
        assert r_t1.status_code == 200
        assert select_calls == calls_before  # already warm from /api/bootstrap!

        # 4. Write mutation automatically invalidates server micro-cache
        r_post = client.post("/api/scripts", json={"title": "Updated", "content": "New pitch"})
        assert r_post.status_code == 200
        calls_after_write = select_calls
        r_t2 = client.get("/api/team")
        assert r_t2.status_code == 200
        assert select_calls > calls_after_write
    finally:
        app.dependency_overrides.pop(get_auth, None)


def test_daily_phase_progress_counts_unique_persons_not_attempts(monkeypatch):
    """Day-wise phase tracker must count unique persons per day (deduplicating repeated attempts)."""
    from fastapi.testclient import TestClient
    import backend.main as main_mod
    from backend.main import AuthContext, app, get_auth

    fake_phases = [
        {"id": 1, "name": "Phase 1 — Initial", "phase_number": 1, "status": "active", "color": "#4f46e5"},
        {"id": 2, "name": "Phase 2 — Follow-Up", "phase_number": 2, "status": "active", "color": "#10b981"},
    ]
    fake_leads = [
        {"id": 101, "name": "A", "number": "01711000101", "number_status": "Valid", "call_status": "Interested", "attempts": 5, "assigned_to": "u-1", "school": "Ideal", "grade": "Class 9", "coaching_center": "Diction"},
        {"id": 102, "name": "B", "number": "01711000102", "number_status": "Valid", "call_status": "No Answer", "attempts": 1, "assigned_to": "u-1", "school": "Ideal", "grade": "Class 9", "coaching_center": "Diction"},
        {"id": 103, "name": "C", "number": "01711000103", "number_status": "Valid", "call_status": "Callback", "attempts": 1, "assigned_to": "u-2", "school": "Ideal", "grade": "Class 10", "coaching_center": "Diction"},
        {"id": 104, "name": "D", "number": "01711000104", "number_status": "Valid", "call_status": "Pending", "attempts": 0, "assigned_to": "u-2", "school": "Ideal", "grade": "Class 10", "coaching_center": "Diction"},
    ]
    fake_phase_leads = [
        {"id": 1, "phase_id": 1, "lead_id": 101, "assigned_to": "u-1", "call_status": "Interested", "attempts": 5, "last_called_at": "2027-01-01T10:00:00+00:00", "lead": fake_leads[0]},
        {"id": 2, "phase_id": 1, "lead_id": 102, "assigned_to": "u-1", "call_status": "No Answer", "attempts": 1, "last_called_at": "2026-12-31T08:00:00+00:00", "lead": fake_leads[1]},
        {"id": 3, "phase_id": 1, "lead_id": 103, "assigned_to": "u-2", "call_status": "Callback", "attempts": 1, "last_called_at": "2027-01-01T11:00:00+00:00", "lead": fake_leads[2]},
        {"id": 4, "phase_id": 1, "lead_id": 104, "assigned_to": "u-2", "call_status": "Pending", "attempts": 0, "last_called_at": None, "lead": fake_leads[3]},
        {"id": 5, "phase_id": 2, "lead_id": 101, "assigned_to": "u-1", "call_status": "Admitted", "attempts": 2, "last_called_at": "2027-01-02T05:00:00+00:00", "lead": fake_leads[0]},
    ]
    fake_call_logs = [
        # Phase 1, Day 1 (2026-12-31 in UTC+6): 3 attempts to Lead 101 (incl. 1 legacy null lead_id with same number) + 1 attempt to Lead 102 -> 2 unique persons!
        {"id": 1, "phase_id": 1, "lead_id": 101, "phone_number": "01711000101", "user_id": "u-1", "started_at": "2026-12-31T04:00:00Z", "duration_seconds": 0, "disposition": "No Answer", "state": "disconnected"},
        {"id": 2, "phase_id": 1, "lead_id": 101, "phone_number": "01711000101", "user_id": "u-1", "started_at": "2026-12-31T05:00:00Z", "duration_seconds": 45, "disposition": "Interested", "state": "disconnected"},
        {"id": 3, "phase_id": 1, "lead_id": None, "phone_number": "+8801711000101", "user_id": "u-1", "started_at": "2026-12-31T06:00:00Z", "duration_seconds": 10, "disposition": None, "state": "disconnected"},
        {"id": 4, "phase_id": 1, "lead_id": 102, "phone_number": "01711000102", "user_id": "u-1", "started_at": "2026-12-31T08:00:00Z", "duration_seconds": 0, "disposition": "No Answer", "state": "disconnected"},
        # Phase 1, Day 2 (2027-01-01 in UTC+6 — note 2026-12-31T20:00:00Z is 2027-01-01 02:00 BDT!):
        # 2 repeat attempts to Lead 101 + 1 new attempt to Lead 103 -> 2 unique persons on Day 2 (1 new, 1 repeat, cumulative 3)!
        {"id": 5, "phase_id": 1, "lead_id": 101, "phone_number": "01711000101", "user_id": "u-1", "started_at": "2026-12-31T20:00:00Z", "duration_seconds": 30, "disposition": "Interested", "state": "disconnected"},
        {"id": 6, "phase_id": 1, "lead_id": 101, "phone_number": "01711000101", "user_id": "u-1", "started_at": "2027-01-01T04:00:00Z", "duration_seconds": 20, "disposition": "Interested", "state": "disconnected"},
        {"id": 7, "phase_id": 1, "lead_id": 103, "phone_number": "01711000103", "user_id": "u-2", "started_at": "2027-01-01T05:00:00Z", "duration_seconds": 15, "disposition": "Callback", "state": "disconnected"},
        # Phase 2, Day 3 (2027-01-02 in UTC+6): 2 attempts to Lead 101 -> 1 unique person!
        {"id": 8, "phase_id": 2, "lead_id": 101, "phone_number": "01711000101", "user_id": "u-1", "started_at": "2027-01-02T04:00:00Z", "duration_seconds": 0, "disposition": None, "state": "disconnected"},
        {"id": 9, "phase_id": 2, "lead_id": 101, "phone_number": "01711000101", "user_id": "u-1", "started_at": "2027-01-02T05:00:00Z", "duration_seconds": 60, "disposition": "Admitted", "state": "disconnected"},
    ]
    fake_profiles = [
        {"id": "u-1", "full_name": "Nafiza", "email": "nafiza@example.com", "role": "admin"},
        {"id": "u-2", "full_name": "Rafi", "email": "rafi@example.com", "role": "caller"},
    ]

    async def fake_select(token, table, params=None, with_count=False):
        if table == "call_phases":
            return fake_phases, len(fake_phases)
        if table == "profiles":
            return fake_profiles, len(fake_profiles)
        return [], 0

    async def fake_select_all(token, table, params=None, page_size=1000):
        if table == "leads":
            return fake_leads
        if table == "phase_leads":
            return fake_phase_leads
        if table == "call_logs":
            return fake_call_logs
        return []

    monkeypatch.setattr(main_mod.sb, "select", fake_select)
    monkeypatch.setattr(main_mod.sb, "select_all", fake_select_all)

    client = TestClient(app)
    app.dependency_overrides[get_auth] = lambda: AuthContext(
        token="admin-tok", user_id="u-1", email="nafiza@example.com",
        profile={"id": "u-1", "full_name": "Nafiza", "role": "admin"},
    )
    try:
        # tz_offset=-360 corresponds to Asia/Dhaka (UTC+6)
        r = client.get("/api/analytics/summary?tz_offset=-360")
        assert r.status_code == 200
        body = r.json()

        daily = {p["phase_id"]: p for p in body["daily_progress_by_phase"]}
        assert 1 in daily and 2 in daily

        p1 = daily[1]
        assert p1["enrolled"] == 4
        assert p1["total_unique_persons"] == 3  # leads 101, 102, 103
        assert p1["total_attempts"] == 7        # 4 on Dec 31 + 3 on Jan 1
        assert p1["coverage_pct"] == 75.0
        assert p1["active_days"] == 2
        assert p1["avg_per_day"] == 2.0

        # Newest-first order: 2027-01-01 then 2026-12-31
        d_jan1, d_dec31 = p1["days"][0], p1["days"][1]
        assert d_dec31["date"] == "2026-12-31"
        assert d_dec31["unique_persons"] == 2   # 3 attempts on Lead 101 + 1 on Lead 102 -> 2 persons!
        assert d_dec31["raw_attempts"] == 4
        assert d_dec31["new_persons"] == 2
        assert d_dec31["repeat_persons"] == 0
        assert d_dec31["cumulative_unique"] == 2
        assert d_dec31["cumulative_pct"] == 50.0

        assert d_jan1["date"] == "2027-01-01"
        assert d_jan1["unique_persons"] == 2    # 2 attempts on Lead 101 + 1 on Lead 103 -> 2 persons!
        assert d_jan1["raw_attempts"] == 3
        assert d_jan1["new_persons"] == 1       # Only Lead 103 is new
        assert d_jan1["repeat_persons"] == 1    # Lead 101 is a repeat from Dec 31
        assert d_jan1["cumulative_unique"] == 3 # Cumulative stays 3 (no double count!)
        assert d_jan1["cumulative_pct"] == 75.0
        assert len(d_jan1["callers"]) == 2

        p2 = daily[2]
        assert p2["enrolled"] == 1
        assert p2["total_unique_persons"] == 1
        assert p2["total_attempts"] == 2
        assert p2["days"][0]["date"] == "2027-01-02"
        assert p2["days"][0]["unique_persons"] == 1
        assert p2["days"][0]["raw_attempts"] == 2
        assert p2["days"][0]["interested_persons"] == 1
    finally:
        app.dependency_overrides.pop(get_auth, None)










