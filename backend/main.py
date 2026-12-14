"""AutoKal FastAPI Backend — REST API, CSV Engine, Live WebSocket Bridge & Static UI."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import (
    Depends,
    FastAPI,
    File,
    Header,
    HTTPException,
    Query,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, PlainTextResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from .config import BASE_DIR, settings
from .phone_utils import (
    VALID_CALL_STATUSES,
    export_leads_to_csv,
    normalize_phone,
    parse_csv_leads,
    parse_spreadsheet_leads,
)
from .schemas import (
    BulkAssignRequest,
    BulkDeleteRequest,
    CallControlRequest,
    CallLogWrapupUpdate,
    DeviceSimUpdate,
    DialRequest,
    LeadCreate,
    LeadUpdate,
    LoginRequest,
    RefreshRequest,
    SignupRequest,
    TeamMemberCreate,
    TeamMemberUpdate,
)
from .supabase_service import SupabaseAPIError, SupabaseService

sb = SupabaseService()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    yield
    await sb.close()


app = FastAPI(
    title="AutoKal API",
    version="1.0.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class AuthContext:
    def __init__(self, token: str, user_id: str, email: str, profile: dict[str, Any]):
        self.token = token
        self.user_id = user_id
        self.email = email
        self.profile = profile
        self.role = profile.get("role", "caller")

    @property
    def is_admin(self) -> bool:
        return self.role == "admin"


def _handle_sb_error(exc: SupabaseAPIError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=exc.message)


async def get_auth(authorization: str = Header(default="")) -> AuthContext:
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer token")
    token = authorization[7:].strip()
    if not token:
        raise HTTPException(status_code=401, detail="Empty Bearer token")
    try:
        user = await sb.get_user(token)
        user_id = user["id"]
        rows, _ = await sb.select(
            token,
            "profiles",
            {"id": f"eq.{user_id}", "select": "*"},
        )
        profile = rows[0] if rows else {
            "id": user_id,
            "email": user.get("email", ""),
            "full_name": user.get("user_metadata", {}).get("full_name", ""),
            "role": "caller",
            "is_active": True,
        }
        return AuthContext(
            token=token,
            user_id=user_id,
            email=user.get("email", ""),
            profile=profile,
        )
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


def _compute_device_online(device: dict[str, Any]) -> dict[str, Any]:
    """Compute effective online/offline state from last_seen_at heartbeat."""
    enriched = dict(device)
    last_seen_raw = device.get("last_seen_at")
    is_online = False
    if last_seen_raw:
        try:
            dt = datetime.fromisoformat(last_seen_raw.replace("Z", "+00:00"))
            age = (datetime.now(timezone.utc) - dt).total_seconds()
            is_online = age <= settings.DEVICE_ONLINE_TIMEOUT_SECONDS
        except Exception:
            is_online = False
    enriched["is_online"] = is_online
    if not is_online:
        enriched["effective_status"] = "offline"
    else:
        enriched["effective_status"] = device.get("status") or "online"
    return enriched


def _build_lead_filter_params(
    *,
    search: str = "",
    coaching_center: str = "",
    school: str = "",
    grade: str = "",
    group_name: str = "",
    number_status: str = "",
    call_status: str = "",
    assigned_to: str = "",
    campaign_id: int | None = None,
    duplicates_only: bool = False,
    followups_only: bool = False,
) -> list[tuple[str, str]]:
    params: list[tuple[str, str]] = [("select", "*")]
    if coaching_center:
        params.append(("coaching_center", f"eq.{coaching_center}"))
    if school:
        params.append(("school", f"eq.{school}"))
    if grade:
        params.append(("grade", f"eq.{grade}"))
    if group_name:
        params.append(("group_name", f"eq.{group_name}"))
    if number_status:
        params.append(("number_status", f"eq.{number_status}"))
    if call_status:
        params.append(("call_status", f"eq.{call_status}"))
    if assigned_to == "unassigned":
        params.append(("assigned_to", "is.null"))
    elif assigned_to:
        params.append(("assigned_to", f"eq.{assigned_to}"))
    if campaign_id is not None:
        params.append(("campaign_id", f"eq.{campaign_id}"))
    if duplicates_only:
        params.append(("duplicate_number", "eq.true"))
    if followups_only:
        params.append(("next_followup_at", "not.is.null"))
    if search.strip():
        q = search.strip().replace(",", " ").replace("(", "").replace(")", "")
        params.append(
            (
                "or",
                f"(name.ilike.*{q}*,number.ilike.*{q}*,number_raw.ilike.*{q}*,comment.ilike.*{q}*,school.ilike.*{q}*)",
            )
        )
    return params


# ── Health & Public Config ────────────────────────────────────────────────────

APK_FILENAME = "AutoKal-Caller-v1.0.2.apk"


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "supabase_url": settings.SUPABASE_URL,
        "demo_csv_available": settings.DEMO_CSV_PATH.exists(),
        "apk_version": "1.0.2",
        "apk_download_url": "/api/download/apk",
    }


@app.get("/api/download/apk")
async def download_android_apk():
    """Download the latest AutoKal Android Caller APK directly from Supabase Storage CDN (or local build)."""
    if settings.SUPABASE_URL:
        public_url = (
            f"{settings.SUPABASE_URL}/storage/v1/object/public/releases/{APK_FILENAME}"
            f"?download={APK_FILENAME}"
        )
        return RedirectResponse(url=public_url, status_code=302)
    local_apk = BASE_DIR / "android_app" / "app" / "build" / "outputs" / "apk" / "debug" / "app-debug.apk"
    if local_apk.exists():
        return FileResponse(
            str(local_apk),
            media_type="application/vnd.android.package-archive",
            filename=APK_FILENAME,
        )
    raise HTTPException(status_code=404, detail="Android APK is not available yet")


# ── Auth Endpoints ────────────────────────────────────────────────────────────

@app.post("/api/auth/signup")
async def auth_signup(body: SignupRequest) -> dict[str, Any]:
    try:
        data = await sb.signup(body.email, body.password, body.full_name)
        session_token = data.get("access_token")
        user_obj = data.get("user") or (data if data.get("id") else None)
        profile = None
        if session_token and user_obj and user_obj.get("id"):
            rows, _ = await sb.select(
                session_token,
                "profiles",
                {"id": f"eq.{user_obj['id']}", "select": "*"},
            )
            profile = rows[0] if rows else None
        return {
            "access_token": session_token,
            "refresh_token": data.get("refresh_token"),
            "user": user_obj,
            "profile": profile,
            "confirmation_required": session_token is None,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/auth/login")
async def auth_login(body: LoginRequest) -> dict[str, Any]:
    try:
        data = await sb.login(body.email, body.password)
        token = data["access_token"]
        user_id = data["user"]["id"]
        rows, _ = await sb.select(token, "profiles", {"id": f"eq.{user_id}", "select": "*"})
        return {
            "access_token": token,
            "refresh_token": data.get("refresh_token"),
            "expires_in": data.get("expires_in"),
            "user": data.get("user"),
            "profile": rows[0] if rows else None,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/auth/refresh")
async def auth_refresh(body: RefreshRequest) -> dict[str, Any]:
    try:
        data = await sb.refresh(body.refresh_token)
        token = data["access_token"]
        user_id = data["user"]["id"]
        rows, _ = await sb.select(token, "profiles", {"id": f"eq.{user_id}", "select": "*"})
        return {
            "access_token": token,
            "refresh_token": data.get("refresh_token"),
            "expires_in": data.get("expires_in"),
            "user": data.get("user"),
            "profile": rows[0] if rows else None,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.get("/api/auth/me")
async def auth_me(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    return {
        "user_id": auth.user_id,
        "email": auth.email,
        "profile": auth.profile,
        "supabase_url": settings.SUPABASE_URL,
    }


@app.post("/api/auth/logout")
async def auth_logout(auth: AuthContext = Depends(get_auth)) -> dict[str, str]:
    await sb.logout(auth.token)
    return {"status": "logged_out"}


# ── Team Management (Admin) ───────────────────────────────────────────────────

@app.get("/api/team")
async def list_team(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    try:
        profiles, _ = await sb.select(
            auth.token,
            "profiles",
            {"select": "*", "order": "created_at.asc"},
        )
        return {"members": profiles, "is_admin": auth.is_admin}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/team/members")
async def create_team_member(
    body: TeamMemberCreate,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    try:
        signup_res = await sb.signup(body.email, body.password, body.full_name)
        user_obj = signup_res.get("user") or (signup_res if signup_res.get("id") else {})
        new_uid = user_obj.get("id")
        if not new_uid:
            raise HTTPException(status_code=400, detail="Could not create user account")

        if body.role == "admin":
            await sb.update(auth.token, "profiles", {"id": f"eq.{new_uid}"}, {"role": "admin"})

        rows, _ = await sb.select(auth.token, "profiles", {"id": f"eq.{new_uid}", "select": "*"})
        member = rows[0] if rows else {
            "id": new_uid,
            "email": body.email.strip(),
            "full_name": body.full_name.strip(),
            "role": body.role,
            "is_active": True,
        }
        return {
            "member": member,
            "confirmation_required": signup_res.get("access_token") is None,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.patch("/api/team/{member_id}")
async def update_team_member(
    member_id: str,
    body: TeamMemberUpdate,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    updates = {k: v for k, v in body.model_dump().items() if v is not None}
    if not updates:
        raise HTTPException(status_code=400, detail="No fields to update")
    try:
        rows = await sb.update(auth.token, "profiles", {"id": f"eq.{member_id}"}, updates)
        if not rows:
            raise HTTPException(status_code=404, detail="Member not found")
        return {"member": rows[0]}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


# ── Campaigns ─────────────────────────────────────────────────────────────────

@app.get("/api/campaigns")
async def list_campaigns(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    try:
        rows, _ = await sb.select(
            auth.token,
            "campaigns",
            {"select": "*", "order": "created_at.desc"},
        )
        return {"campaigns": rows}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.delete("/api/campaigns/{campaign_id}")
async def delete_campaign(campaign_id: int, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    try:
        deleted = await sb.delete(auth.token, "campaigns", {"id": f"eq.{campaign_id}"})
        return {"deleted": len(deleted)}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


# ── Leads CRUD, Search, Bulk Assign & CSV Import/Export ───────────────────────

@app.get("/api/leads/filters")
async def get_lead_filters(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    try:
        rows, _ = await sb.select(
            auth.token,
            "leads",
            {"select": "coaching_center,school,grade,group_name,number_status,call_status", "limit": "5000"},
        )
        campaigns, _ = await sb.select(
            auth.token,
            "campaigns",
            {"select": "id,name,source_file", "order": "created_at.desc"},
        )
        return {
            "coaching_centers": sorted({r["coaching_center"] for r in rows if r.get("coaching_center")}),
            "schools": sorted({r["school"] for r in rows if r.get("school")}),
            "grades": sorted({r["grade"] for r in rows if r.get("grade")}),
            "groups": sorted({r["group_name"] for r in rows if r.get("group_name")}),
            "number_statuses": ["Valid", "Manual Input Needed", "Missing", "Invalid"],
            "call_statuses": sorted(VALID_CALL_STATUSES),
            "campaigns": campaigns,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.get("/api/leads")
async def list_leads(
    search: str = "",
    coaching_center: str = "",
    school: str = "",
    grade: str = "",
    group_name: str = "",
    number_status: str = "",
    call_status: str = "",
    assigned_to: str = "",
    campaign_id: int | None = None,
    duplicates_only: bool = False,
    followups_only: bool = False,
    sort_by: str = "id",
    sort_dir: str = "asc",
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    allowed_sort = {
        "id",
        "sl",
        "name",
        "number",
        "school",
        "grade",
        "call_status",
        "number_status",
        "attempts",
        "next_followup_at",
        "last_called_at",
        "updated_at",
    }
    col = sort_by if sort_by in allowed_sort else "id"
    direction = "desc" if sort_dir.lower() == "desc" else "asc"
    params = _build_lead_filter_params(
        search=search,
        coaching_center=coaching_center,
        school=school,
        grade=grade,
        group_name=group_name,
        number_status=number_status,
        call_status=call_status,
        assigned_to=assigned_to,
        campaign_id=campaign_id,
        duplicates_only=duplicates_only,
        followups_only=followups_only,
    )
    params.extend(
        [
            ("order", f"{col}.{direction}.nullslast,id.asc"),
            ("limit", str(limit)),
            ("offset", str(offset)),
        ]
    )
    try:
        rows, total = await sb.select(auth.token, "leads", params, with_count=True)
        return {
            "leads": rows,
            "total": total if total is not None else len(rows),
            "limit": limit,
            "offset": offset,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/leads")
async def create_lead(body: LeadCreate, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    raw_input = body.number_raw or body.number
    normalized, number_status = normalize_phone(raw_input, body.number)
    call_status = body.call_status if body.call_status in VALID_CALL_STATUSES else "Pending"

    is_duplicate = False
    if normalized and number_status == "Valid":
        existing, _ = await sb.select(
            auth.token,
            "leads",
            {"number": f"eq.{normalized}", "select": "id", "limit": "1"},
        )
        is_duplicate = len(existing) > 0

    assigned_to = body.assigned_to if auth.is_admin else (body.assigned_to or auth.user_id)
    row = {
        "campaign_id": body.campaign_id,
        "coaching_center": body.coaching_center.strip(),
        "school": body.school.strip(),
        "grade": body.grade.strip(),
        "group_name": body.group_name.strip(),
        "source_file": body.source_file.strip() or "Manual Entry",
        "source_row": body.source_row,
        "sl": body.sl,
        "name": body.name.strip() or "(No Name)",
        "number_raw": raw_input.strip(),
        "number": normalized,
        "number_status": number_status,
        "duplicate_number": is_duplicate,
        "comment": body.comment.strip(),
        "contact_type": body.contact_type.strip(),
        "call_status": call_status,
        "attempts": 0,
        "assigned_to": assigned_to,
        "next_followup_at": body.next_followup_at or None,
        "created_by": auth.user_id,
    }
    try:
        inserted = await sb.insert(auth.token, "leads", row)
        if is_duplicate and normalized:
            await sb.update(
                auth.token,
                "leads",
                {"number": f"eq.{normalized}"},
                {"duplicate_number": True},
            )
        return {"lead": inserted[0]}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.patch("/api/leads/{lead_id}")
async def update_lead(
    lead_id: int,
    body: LeadUpdate,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    raw_updates = body.model_dump(exclude_unset=True)
    if not raw_updates:
        raise HTTPException(status_code=400, detail="No fields provided")

    updates: dict[str, Any] = {}
    for k, v in raw_updates.items():
        if k == "call_status" and v not in VALID_CALL_STATUSES:
            raise HTTPException(status_code=400, detail=f"Invalid call_status: {v}")
        if k == "assigned_to" and not auth.is_admin and v not in (None, auth.user_id):
            raise HTTPException(status_code=403, detail="Only admins can reassign to other callers")
        updates[k] = v

    # Re-normalize whenever number or number_raw is edited
    if "number" in raw_updates or "number_raw" in raw_updates:
        raw_val = raw_updates.get("number_raw")
        num_val = raw_updates.get("number")
        normalized, number_status = normalize_phone(
            raw_val if raw_val is not None else num_val,
            num_val if num_val is not None else raw_val,
        )
        updates["number"] = normalized
        if "number_raw" not in raw_updates and num_val is not None:
            updates["number_raw"] = num_val
        updates["number_status"] = number_status
        if normalized and number_status == "Valid":
            dupes, _ = await sb.select(
                auth.token,
                "leads",
                [("number", f"eq.{normalized}"), ("id", f"neq.{lead_id}"), ("select", "id")],
            )
            updates["duplicate_number"] = len(dupes) > 0
        else:
            updates["duplicate_number"] = False

    if "next_followup_at" in updates and updates["next_followup_at"] == "":
        updates["next_followup_at"] = None

    try:
        rows = await sb.update(auth.token, "leads", {"id": f"eq.{lead_id}"}, updates)
        if not rows:
            raise HTTPException(status_code=404, detail="Lead not found or access denied")
        return {"lead": rows[0]}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.delete("/api/leads/{lead_id}")
async def delete_lead(lead_id: int, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    try:
        deleted = await sb.delete(auth.token, "leads", {"id": f"eq.{lead_id}"})
        if not deleted:
            raise HTTPException(status_code=404, detail="Lead not found or access denied")
        return {"deleted": len(deleted), "id": lead_id}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/leads/bulk-delete")
async def bulk_delete_leads(
    body: BulkDeleteRequest,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    ids_csv = ",".join(str(i) for i in body.lead_ids)
    try:
        deleted = await sb.delete(auth.token, "leads", {"id": f"in.({ids_csv})"})
        return {"deleted": len(deleted)}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/leads/bulk-assign")
async def bulk_assign_leads(
    body: BulkAssignRequest,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Only admins can bulk-assign leads")
    try:
        updated_count = 0
        if body.round_robin_user_ids:
            targets = [u for u in body.round_robin_user_ids if u]
            if not targets:
                raise HTTPException(status_code=400, detail="No valid callers selected")
            buckets: dict[str, list[int]] = {u: [] for u in targets}
            for idx, lead_id in enumerate(body.lead_ids):
                buckets[targets[idx % len(targets)]].append(lead_id)
            for uid, ids in buckets.items():
                if ids:
                    ids_csv = ",".join(str(i) for i in ids)
                    res = await sb.update(
                        auth.token,
                        "leads",
                        {"id": f"in.({ids_csv})"},
                        {"assigned_to": uid},
                    )
                    updated_count += len(res)
        else:
            ids_csv = ",".join(str(i) for i in body.lead_ids)
            res = await sb.update(
                auth.token,
                "leads",
                {"id": f"in.({ids_csv})"},
                {"assigned_to": body.assigned_to},
            )
            updated_count = len(res)
        return {"updated": updated_count}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


async def _import_parsed_leads(
    auth: AuthContext,
    parsed: list[dict[str, Any]],
    filename: str,
    sheets_processed: list[str],
    campaign_name: str | None = None,
    assign_to: str | None = None,
) -> dict[str, Any]:
    if not parsed:
        raise HTTPException(status_code=400, detail="File contains no importable rows")

    first = parsed[0]
    camp_rows = await sb.insert(
        auth.token,
        "campaigns",
        {
            "name": (campaign_name or Path(filename).stem or "Imported File").strip(),
            "coaching_center": first.get("coaching_center", ""),
            "school": first.get("school", ""),
            "grade": first.get("grade", ""),
            "group_name": first.get("group_name", ""),
            "source_file": filename,
            "created_by": auth.user_id,
        },
    )
    campaign = camp_rows[0]
    effective_assignee = assign_to if auth.is_admin else auth.user_id

    for row in parsed:
        row["campaign_id"] = campaign["id"]
        row["assigned_to"] = effective_assignee
        row["created_by"] = auth.user_id

    inserted = await sb.insert(auth.token, "leads", parsed, chunk_size=200)
    valid_count = sum(1 for r in inserted if r.get("number_status") == "Valid")
    manual_count = sum(1 for r in inserted if r.get("number_status") == "Manual Input Needed")
    missing_count = sum(1 for r in inserted if r.get("number_status") == "Missing")
    duplicate_count = sum(1 for r in inserted if r.get("duplicate_number"))
    return {
        "campaign": campaign,
        "sheets_processed": sheets_processed,
        "sheet_count": len(sheets_processed),
        "imported": len(inserted),
        "valid": valid_count,
        "manual_input_needed": manual_count,
        "missing": missing_count,
        "duplicates": duplicate_count,
    }


@app.post("/api/leads/import-csv")
async def import_csv_upload(
    file: UploadFile = File(...),
    campaign_name: str = Query(default=""),
    assign_to: str | None = Query(default=None),
    only_core_fields: bool = Query(default=True),
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    raw_bytes = await file.read()
    filename = file.filename or "upload.csv"
    try:
        existing_rows, _ = await sb.select(
            auth.token,
            "leads",
            {"select": "number", "number": "neq.", "limit": "10000"},
        )
        existing_numbers = {r["number"] for r in existing_rows if r.get("number")}
        try:
            parsed, sheets_processed = parse_spreadsheet_leads(
                raw_bytes,
                filename=filename,
                existing_numbers=existing_numbers,
                only_core_fields=only_core_fields,
            )
        except ValueError as ve:
            raise HTTPException(status_code=400, detail=str(ve))
        except Exception as pe:
            raise HTTPException(status_code=400, detail=f"Could not read file '{filename}': {pe}")

        return await _import_parsed_leads(
            auth,
            parsed,
            filename=filename,
            sheets_processed=sheets_processed,
            campaign_name=campaign_name or None,
            assign_to=assign_to or None,
        )
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/leads/import-demo-csv")
async def import_demo_csv(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    if not settings.DEMO_CSV_PATH.exists():
        raise HTTPException(status_code=404, detail="Demo csv.csv not found in workspace")
    raw_bytes = settings.DEMO_CSV_PATH.read_bytes()
    try:
        existing_rows, _ = await sb.select(
            auth.token,
            "leads",
            {"select": "number", "number": "neq.", "limit": "10000"},
        )
        existing_numbers = {r["number"] for r in existing_rows if r.get("number")}
        parsed, sheets_processed = parse_spreadsheet_leads(
            raw_bytes,
            filename=settings.DEMO_CSV_PATH.name,
            existing_numbers=existing_numbers,
            only_core_fields=False,
        )
        return await _import_parsed_leads(
            auth,
            parsed,
            filename=settings.DEMO_CSV_PATH.name,
            sheets_processed=sheets_processed,
            campaign_name="Demo CSV — Police Smrity School SSC 27",
            assign_to=auth.user_id,
        )
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.get("/api/leads/export-csv")
async def export_csv(
    search: str = "",
    coaching_center: str = "",
    school: str = "",
    grade: str = "",
    group_name: str = "",
    number_status: str = "",
    call_status: str = "",
    assigned_to: str = "",
    campaign_id: int | None = None,
    duplicates_only: bool = False,
    followups_only: bool = False,
    auth: AuthContext = Depends(get_auth),
) -> PlainTextResponse:
    params = _build_lead_filter_params(
        search=search,
        coaching_center=coaching_center,
        school=school,
        grade=grade,
        group_name=group_name,
        number_status=number_status,
        call_status=call_status,
        assigned_to=assigned_to,
        campaign_id=campaign_id,
        duplicates_only=duplicates_only,
        followups_only=followups_only,
    )
    params.extend([("order", "id.asc"), ("limit", "10000")])
    try:
        rows, _ = await sb.select(auth.token, "leads", params)
        csv_content = export_leads_to_csv(rows)
        return PlainTextResponse(
            content="\ufeff" + csv_content,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="autokal_leads_export.csv"'},
        )
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


# ── Paired Android Devices & Dual-SIM Selection ───────────────────────────────

@app.get("/api/devices")
async def list_devices(
    mine_only: bool = Query(default=True),
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    params: dict[str, str] = {"select": "*", "order": "last_seen_at.desc"}
    if mine_only or not auth.is_admin:
        params["user_id"] = f"eq.{auth.user_id}"
    try:
        rows, _ = await sb.select(auth.token, "devices", params)
        devices = [_compute_device_online(d) for d in rows]
        return {"devices": devices}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.patch("/api/devices/{device_id}/sim")
async def update_device_sim(
    device_id: str,
    body: DeviceSimUpdate,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    try:
        rows = await sb.update(
            auth.token,
            "devices",
            {"id": f"eq.{device_id}", "user_id": f"eq.{auth.user_id}"},
            {"selected_sim_slot": body.selected_sim_slot},
        )
        if not rows:
            raise HTTPException(status_code=404, detail="Device not found")
        return {"device": _compute_device_online(rows[0])}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.delete("/api/devices/{device_id}")
async def delete_device(device_id: str, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    try:
        deleted = await sb.delete(auth.token, "devices", {"id": f"eq.{device_id}"})
        return {"deleted": len(deleted)}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


# ── Live Call Control (Windows -> Supabase -> Android) ────────────────────────

@app.post("/api/calls/dial")
async def dial_lead(body: DialRequest, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    normalized, num_status = normalize_phone(body.phone_number)
    dial_number = normalized if num_status == "Valid" else body.phone_number.strip()
    if not dial_number:
        raise HTTPException(status_code=400, detail="Valid phone number is required")

    try:
        dev_rows, _ = await sb.select(
            auth.token,
            "devices",
            {"id": f"eq.{body.device_id}", "user_id": f"eq.{auth.user_id}", "select": "*"},
        )
        if not dev_rows:
            raise HTTPException(status_code=404, detail="Paired Android device not found")
        device = _compute_device_online(dev_rows[0])
        sim_slot = body.sim_slot if body.sim_slot is not None else device.get("selected_sim_slot", 0)

        lead_name = body.lead_name
        lead_meta = body.lead_meta
        updated_lead = None

        if body.lead_id is not None:
            lead_rows, _ = await sb.select(
                auth.token, "leads", {"id": f"eq.{body.lead_id}", "select": "*"}
            )
            if lead_rows:
                lead = lead_rows[0]
                lead_name = lead_name or lead.get("name") or "(No Name)"
                parts = [
                    p
                    for p in [
                        lead.get("coaching_center"),
                        lead.get("school"),
                        lead.get("grade"),
                        lead.get("group_name"),
                    ]
                    if p
                ]
                lead_meta = lead_meta or " • ".join(parts)
                now_iso = datetime.now(timezone.utc).isoformat()
                upd = await sb.update(
                    auth.token,
                    "leads",
                    {"id": f"eq.{body.lead_id}"},
                    {
                        "call_status": "Calling",
                        "attempts": int(lead.get("attempts") or 0) + 1,
                        "last_called_at": now_iso,
                    },
                )
                updated_lead = upd[0] if upd else lead

        # Close any stale open call_logs and expire old pending commands before dialing
        now_iso = datetime.now(timezone.utc).isoformat()
        await sb.update(
            auth.token,
            "call_logs",
            {
                "user_id": f"eq.{auth.user_id}",
                "state": "in.(initiating,dialing,ringing,active)",
            },
            {"state": "disconnected", "ended_at": now_iso},
        )
        await sb.update(
            auth.token,
            "call_commands",
            {
                "device_id": f"eq.{body.device_id}",
                "status": "eq.pending",
            },
            {"status": "expired"},
        )

        # Create call_log FIRST so call_log_id is embedded inside call_commands.payload (zero race condition)
        log_rows = await sb.insert(
            auth.token,
            "call_logs",
            {
                "user_id": auth.user_id,
                "device_id": body.device_id,
                "lead_id": body.lead_id,
                "phone_number": dial_number,
                "lead_name": lead_name,
                "sim_slot": sim_slot,
                "state": "initiating",
            },
        )
        call_log = log_rows[0]

        cmd_rows = await sb.insert(
            auth.token,
            "call_commands",
            {
                "user_id": auth.user_id,
                "device_id": body.device_id,
                "lead_id": body.lead_id,
                "command": "DIAL",
                "phone_number": dial_number,
                "lead_name": lead_name,
                "lead_meta": lead_meta,
                "sim_slot": sim_slot,
                "payload": {"call_log_id": call_log["id"]},
                "status": "pending",
            },
        )
        command = cmd_rows[0]

        # Link command_id back onto call_log
        updated_logs = await sb.update(
            auth.token,
            "call_logs",
            {"id": f"eq.{call_log['id']}"},
            {"command_id": command["id"]},
        )
        if updated_logs:
            call_log = updated_logs[0]

        return {
            "command": command,
            "call_log": call_log,
            "lead": updated_lead,
            "device_online": device["is_online"],
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/calls/control")
async def control_call(
    body: CallControlRequest,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    try:
        cmd_rows = await sb.insert(
            auth.token,
            "call_commands",
            {
                "user_id": auth.user_id,
                "device_id": body.device_id,
                "lead_id": body.lead_id,
                "command": body.command,
                "payload": body.payload,
                "status": "pending",
            },
        )
        force_cleared = False
        if body.command in ("END_CALL", "REJECT_CALL"):
            dev_rows, _ = await sb.select(
                auth.token,
                "devices",
                {"id": f"eq.{body.device_id}", "user_id": f"eq.{auth.user_id}", "select": "*"},
            )
            device_online = _compute_device_online(dev_rows[0])["is_online"] if dev_rows else False
            if body.payload.get("force_clear") or not device_online:
                now_iso = datetime.now(timezone.utc).isoformat()
                await sb.update(
                    auth.token,
                    "call_logs",
                    {
                        "user_id": f"eq.{auth.user_id}",
                        "state": "in.(initiating,dialing,ringing,active)",
                    },
                    {"state": "disconnected", "ended_at": now_iso},
                )
                force_cleared = True
        return {"command": cmd_rows[0], "force_cleared": force_cleared}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.get("/api/calls/active")
async def get_active_call(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    try:
        logs, _ = await sb.select(
            auth.token,
            "call_logs",
            {
                "user_id": f"eq.{auth.user_id}",
                "state": "in.(initiating,dialing,ringing,active)",
                "order": "started_at.desc",
                "limit": "1",
                "select": "*",
            },
        )
        cmds, _ = await sb.select(
            auth.token,
            "call_commands",
            {
                "user_id": f"eq.{auth.user_id}",
                "order": "created_at.desc",
                "limit": "5",
                "select": "*",
            },
        )
        return {
            "active_call": logs[0] if logs else None,
            "recent_commands": cmds,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.get("/api/calls/logs")
async def list_call_logs(
    lead_id: int | None = None,
    limit: int = Query(default=50, ge=1, le=500),
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    params: list[tuple[str, str]] = [
        ("select", "*"),
        ("order", "started_at.desc"),
        ("limit", str(limit)),
    ]
    if lead_id is not None:
        params.append(("lead_id", f"eq.{lead_id}"))
    try:
        rows, _ = await sb.select(auth.token, "call_logs", params)
        return {"logs": rows}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.patch("/api/calls/logs/{log_id}")
async def update_call_log(
    log_id: int,
    body: CallLogWrapupUpdate,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    try:
        rows = await sb.update(
            auth.token,
            "call_logs",
            {"id": f"eq.{log_id}"},
            {"disposition": body.disposition, "notes": body.notes},
        )
        return {"log": rows[0] if rows else None}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


# ── Live Analytics Dashboard ──────────────────────────────────────────────────

@app.get("/api/analytics/summary")
async def analytics_summary(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    try:
        leads, _ = await sb.select(
            auth.token,
            "leads",
            {
                "select": "id,coaching_center,school,grade,group_name,number_status,duplicate_number,call_status,attempts,assigned_to,next_followup_at,last_called_at",
                "limit": "10000",
            },
        )
        logs, _ = await sb.select(
            auth.token,
            "call_logs",
            {
                "select": "id,user_id,state,started_at,duration_seconds,disposition",
                "order": "started_at.desc",
                "limit": "2000",
            },
        )
        profiles, _ = await sb.select(
            auth.token, "profiles", {"select": "id,full_name,email,role"}
        )
        profile_map = {p["id"]: p for p in profiles}

        now = datetime.now(timezone.utc)
        today_str = now.date().isoformat()

        total_leads = len(leads)
        valid_numbers = sum(1 for r in leads if r.get("number_status") == "Valid")
        manual_needed = sum(1 for r in leads if r.get("number_status") == "Manual Input Needed")
        missing_numbers = sum(1 for r in leads if r.get("number_status") == "Missing")
        duplicates = sum(1 for r in leads if r.get("duplicate_number"))
        interested = sum(1 for r in leads if r.get("call_status") in ("Interested", "Admitted"))
        admitted = sum(1 for r in leads if r.get("call_status") == "Admitted")
        pending = sum(1 for r in leads if r.get("call_status") == "Pending")

        due_followups = 0
        for r in leads:
            nf = r.get("next_followup_at")
            if nf:
                try:
                    if datetime.fromisoformat(nf.replace("Z", "+00:00")) <= now:
                        due_followups += 1
                except Exception:
                    pass

        calls_today = sum(
            1 for l in logs if (l.get("started_at") or "").startswith(today_str)
        )
        total_talk_seconds = sum(int(l.get("duration_seconds") or 0) for l in logs)
        connected_calls = sum(
            1 for l in logs if int(l.get("duration_seconds") or 0) > 0
        )

        by_status: dict[str, int] = {}
        by_school: dict[str, dict[str, int]] = {}
        by_grade: dict[str, int] = {}
        by_coaching: dict[str, int] = {}
        by_caller: dict[str, dict[str, Any]] = {}

        for r in leads:
            st = r.get("call_status") or "Pending"
            by_status[st] = by_status.get(st, 0) + 1

            sch = r.get("school") or "Unspecified"
            if sch not in by_school:
                by_school[sch] = {"total": 0, "called": 0, "interested": 0}
            by_school[sch]["total"] += 1
            if int(r.get("attempts") or 0) > 0:
                by_school[sch]["called"] += 1
            if st in ("Interested", "Admitted"):
                by_school[sch]["interested"] += 1

            gr = r.get("grade") or "Unspecified"
            by_grade[gr] = by_grade.get(gr, 0) + 1

            cc = r.get("coaching_center") or "Unspecified"
            by_coaching[cc] = by_coaching.get(cc, 0) + 1

            uid = r.get("assigned_to") or "unassigned"
            if uid not in by_caller:
                prof = profile_map.get(uid, {})
                by_caller[uid] = {
                    "user_id": uid,
                    "name": prof.get("full_name") or ("Unassigned" if uid == "unassigned" else uid[:8]),
                    "assigned": 0,
                    "called": 0,
                    "interested": 0,
                    "attempts": 0,
                }
            by_caller[uid]["assigned"] += 1
            if int(r.get("attempts") or 0) > 0:
                by_caller[uid]["called"] += 1
            if st in ("Interested", "Admitted"):
                by_caller[uid]["interested"] += 1
            by_caller[uid]["attempts"] += int(r.get("attempts") or 0)

        return {
            "kpis": {
                "total_leads": total_leads,
                "valid_numbers": valid_numbers,
                "manual_needed": manual_needed,
                "missing_numbers": missing_numbers,
                "duplicates": duplicates,
                "pending": pending,
                "interested": interested,
                "admitted": admitted,
                "due_followups": due_followups,
                "calls_today": calls_today,
                "connected_calls": connected_calls,
                "total_calls": len(logs),
                "total_talk_seconds": total_talk_seconds,
            },
            "by_status": by_status,
            "by_school": [
                {"school": k, **v}
                for k, v in sorted(by_school.items(), key=lambda item: -item[1]["total"])
            ],
            "by_grade": by_grade,
            "by_coaching": by_coaching,
            "leaderboard": sorted(
                by_caller.values(), key=lambda x: (-x["interested"], -x["called"])
            ),
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


# ── Real-Time Sync (HTTP for Vercel Serverless + WebSocket for Local) ─────────

async def _fetch_sync_snapshot(token: str, user_id: str) -> dict[str, Any]:
    devices_raw, _ = await sb.select(
        token,
        "devices",
        {"user_id": f"eq.{user_id}", "order": "last_seen_at.desc", "select": "*"},
    )
    devices = [_compute_device_online(d) for d in devices_raw]

    active_logs, _ = await sb.select(
        token,
        "call_logs",
        {
            "user_id": f"eq.{user_id}",
            "order": "started_at.desc",
            "limit": "1",
            "select": "*",
        },
    )
    latest_log = active_logs[0] if active_logs else None

    incoming_lead = None
    if latest_log and latest_log.get("direction") == "inbound" and latest_log.get("state") in ("ringing", "active"):
        lead_id = latest_log.get("lead_id")
        if lead_id:
            lrows, _ = await sb.select(
                token,
                "leads",
                {"id": f"eq.{lead_id}", "select": "id,name,number,coaching_center,school,grade,group_name,call_status,comment,attempts", "limit": "1"},
            )
            incoming_lead = lrows[0] if lrows else None
        elif latest_log.get("phone_number"):
            norm, status = normalize_phone(latest_log["phone_number"])
            if norm and status == "Valid":
                lrows, _ = await sb.select(
                    token,
                    "leads",
                    {"number": f"eq.{norm}", "select": "id,name,number,coaching_center,school,grade,group_name,call_status,comment,attempts", "order": "attempts.desc,id.desc", "limit": "1"},
                )
                incoming_lead = lrows[0] if lrows else None

    cmds, _ = await sb.select(
        token,
        "call_commands",
        {
            "user_id": f"eq.{user_id}",
            "order": "created_at.desc",
            "limit": "3",
            "select": "id,command,status,error_message,updated_at,lead_id",
        },
    )

    return {
        "type": "sync",
        "devices": devices,
        "latest_call": latest_log,
        "incoming_lead": incoming_lead,
        "recent_commands": cmds,
        "server_time": datetime.now(timezone.utc).isoformat(),
    }


@app.get("/api/sync")
async def http_sync(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    try:
        return await _fetch_sync_snapshot(auth.token, auth.user_id)
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.websocket("/api/ws")
async def live_sync_ws(websocket: WebSocket, token: str = Query(default="")):
    await websocket.accept()
    if not token:
        await websocket.send_json({"type": "error", "message": "Missing token"})
        await websocket.close(code=4001)
        return

    try:
        user = await sb.get_user(token)
        user_id = user["id"]
    except SupabaseAPIError as exc:
        await websocket.send_json({"type": "error", "message": exc.message})
        await websocket.close(code=4001)
        return

    last_fingerprint = ""
    try:
        while True:
            try:
                payload = await _fetch_sync_snapshot(token, user_id)
                devices = payload["devices"]
                latest_log = payload["latest_call"]
                cmds = payload["recent_commands"]
                fp = str(
                    (
                        [(d["id"], d["effective_status"], d.get("battery_level"), d.get("selected_sim_slot"), d.get("is_default_dialer"), d.get("sim_slots")) for d in devices],
                        (latest_log["id"], latest_log["state"], latest_log["duration_seconds"], latest_log.get("ended_at")) if latest_log else None,
                        [(c["id"], c["status"], c.get("error_message")) for c in cmds],
                    )
                )
                if fp != last_fingerprint:
                    last_fingerprint = fp
                    await websocket.send_json(payload)
            except SupabaseAPIError as exc:
                await websocket.send_json({"type": "error", "message": exc.message})
                if exc.status_code == 401:
                    await websocket.close(code=4001)
                    return

            # Wait up to 1.5s while staying responsive to client pings / disconnect
            try:
                msg = await asyncio.wait_for(websocket.receive_text(), timeout=1.5)
                if msg == "ping":
                    await websocket.send_json({"type": "pong"})
            except asyncio.TimeoutError:
                pass
    except WebSocketDisconnect:
        return


# ── Static Frontend Serving ───────────────────────────────────────────────────

STATIC_DIR = BASE_DIR / "windows_app" / "static"
if STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
async def serve_index():
    index_path = STATIC_DIR / "index.html"
    if not index_path.exists():
        return {"message": "AutoKal Backend API is running. UI not built yet."}
    return FileResponse(str(index_path))
