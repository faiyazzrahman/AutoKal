"""AutoKal FastAPI Backend — REST API, CSV Engine, Live WebSocket Bridge & Static UI."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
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
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, PlainTextResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from .cache import auth_cache, data_cache, invalidate_all_data_cache, token_fingerprint
from .config import BASE_DIR, settings
from .phone_utils import (
    VALID_CALL_STATUSES,
    export_leads_to_csv,
    export_leads_to_xls,
    normalize_phone,
    parse_csv_leads,
    parse_spreadsheet_leads,
)
from .schemas import (
    AssignmentFilter,
    BulkAssignRequest,
    BulkDeleteRequest,
    CallControlRequest,
    CallLogWrapupUpdate,
    DeviceSimUpdate,
    DialRequest,
    LeadCreate,
    LeadUpdate,
    LoginRequest,
    PhaseCreate,
    PhaseEnrollFilter,
    PhaseEnrollRequest,
    PhaseUpdate,
    ReclaimLeadsRequest,
    RefreshRequest,
    ScriptNoteUpsert,
    SignupRequest,
    SmartAssignRequest,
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
app.add_middleware(GZipMiddleware, minimum_size=500)


@app.middleware("http")
async def cache_headers_and_invalidation_middleware(request, call_next):
    response = await call_next(request)
    path = request.url.path
    method = request.method.upper()

    # Auto-invalidate server-side micro-caches immediately on any successful write mutation
    if method in ("POST", "PATCH", "PUT", "DELETE") and path.startswith("/api/") and response.status_code < 400:
        readonly_posts = ("/api/assignments/preview", "/api/phases/preview-enroll", "/api/auth/login", "/api/auth/refresh")
        if path not in readonly_posts:
            invalidate_all_data_cache()
        if path.startswith("/api/team") or path == "/api/auth/logout":
            auth_cache.clear()

    # Browser caching headers for fast static asset loading
    if path.startswith("/static/"):
        if path.endswith("sw.js"):
            response.headers["Cache-Control"] = "no-cache"
        else:
            response.headers["Cache-Control"] = "public, max-age=300, stale-while-revalidate=86400"
    elif path == "/api/health":
        response.headers["Cache-Control"] = "public, max-age=60"

    return response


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

    cache_key = f"auth:{token_fingerprint(token)}"
    cached = auth_cache.get(cache_key)
    if cached is not None:
        return cached

    try:
        user = await sb.get_user(token)
        user_id = user["id"]
        rows, _ = await sb.select(
            token,
            "profiles",
            {"id": f"eq.{user_id}", "select": "*"},
        )
        if not rows:
            raise HTTPException(status_code=401, detail="Account has been removed")
        profile = rows[0]
        if profile.get("is_active") is False:
            raise HTTPException(status_code=403, detail="Account is deactivated")
        ctx = AuthContext(
            token=token,
            user_id=user_id,
            email=user.get("email", ""),
            profile=profile,
        )
        auth_cache.set(cache_key, ctx, ttl_seconds=30.0)
        return ctx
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


TO_CALL_STATUSES = ("Pending", "Calling")
COMPLETED_STATUSES = (
    "Interested",
    "Admitted",
    "Not Interested",
    "Wrong Number",
    "Completed",
    "Switched Off",
    "Busy",
    "No Answer",
)
NEEDS_FIX_NUMBER_STATUSES = ("Manual Input Needed", "Missing", "Invalid")
DNC_STATUSES = ("Admitted", "Wrong Number", "Not Interested", "Switched Off")


def _merge_phase_lead_row(pl: dict[str, Any]) -> dict[str, Any]:
    """Merge a phase_leads record with its embedded lead record into a unified Lead view."""
    lead = pl.get("lead") or {}
    merged = dict(lead)
    merged["phase_id"] = pl.get("phase_id")
    merged["phase_lead_id"] = pl.get("id")
    merged["master_call_status"] = lead.get("call_status") or "Pending"
    merged["master_comment"] = lead.get("comment") or ""
    merged["master_attempts"] = int(lead.get("attempts") or 0)
    merged["call_status"] = pl.get("call_status") or "Pending"
    merged["attempts"] = int(pl.get("attempts") or 0)
    merged["comment"] = pl.get("comment") or ""
    merged["assigned_to"] = pl.get("assigned_to")
    merged["next_followup_at"] = pl.get("next_followup_at")
    merged["last_called_at"] = pl.get("last_called_at")
    return merged


async def _attach_phase_history_to_leads(
    token: str,
    leads: list[dict[str, Any]],
    current_phase_id: int | None = None,
) -> None:
    """Attach phase_history (all phases) and previous_phases (prior phases) to each lead in-place."""
    if not leads:
        return
    lead_ids = list({int(l["id"]) for l in leads if l.get("id") is not None})
    if not lead_ids:
        return

    all_pl: list[dict[str, Any]] = []
    for i in range(0, len(lead_ids), 150):
        chunk = lead_ids[i : i + 150]
        ids_csv = ",".join(str(x) for x in chunk)
        part, _ = await sb.select(
            token,
            "phase_leads",
            {
                "lead_id": f"in.({ids_csv})",
                "select": "id,phase_id,lead_id,call_status,attempts,comment,last_called_at,phase:call_phases(id,name,phase_number,color,status)",
                "limit": "1000",
            },
        )
        all_pl.extend(part)

    by_lead: dict[int, list[dict[str, Any]]] = {}
    current_phase_num: int | None = None
    for r in all_pl:
        ph = r.get("phase") or {}
        pid = int(r["phase_id"])
        pnum = int(ph.get("phase_number") or 1)
        if current_phase_id is not None and pid == int(current_phase_id):
            current_phase_num = pnum
        entry = {
            "phase_lead_id": r["id"],
            "phase_id": pid,
            "phase_number": pnum,
            "phase_name": ph.get("name") or f"Phase {pnum}",
            "color": ph.get("color") or "#4f46e5",
            "phase_status": ph.get("status") or "active",
            "call_status": r.get("call_status") or "Pending",
            "attempts": int(r.get("attempts") or 0),
            "comment": r.get("comment") or "",
            "last_called_at": r.get("last_called_at"),
        }
        by_lead.setdefault(int(r["lead_id"]), []).append(entry)

    for entries in by_lead.values():
        entries.sort(key=lambda x: (x["phase_number"], x["phase_id"]))

    for lead in leads:
        lid = int(lead["id"])
        hist = by_lead.get(lid, [])
        lead["phase_history"] = hist
        if current_phase_id is not None:
            lead["previous_phases"] = [
                h
                for h in hist
                if h["phase_id"] != int(current_phase_id)
                and (
                    current_phase_num is None
                    or h["phase_number"] < current_phase_num
                    or (h["phase_number"] == current_phase_num and h["phase_id"] < int(current_phase_id))
                )
            ]
        else:
            lead["previous_phases"] = []


async def _get_prior_dnc_lead_ids(
    token: str,
    phase_id: int,
) -> set[int]:
    """Return lead_ids that hit Not Interested / Switched Off / Wrong Number / Admitted in an earlier phase."""
    try:
        phases, _ = await sb.select(
            token,
            "call_phases",
            {"select": "id,phase_number"},
        )
        cur = next((p for p in phases if int(p["id"]) == int(phase_id)), None)
        if not cur:
            return set()
        cur_num = int(cur.get("phase_number") or 1)
        prior_phase_ids = [
            int(p["id"])
            for p in phases
            if int(p["id"]) != int(phase_id)
            and (
                int(p.get("phase_number") or 1) < cur_num
                or (int(p.get("phase_number") or 1) == cur_num and int(p["id"]) < int(phase_id))
            )
        ]
        if not prior_phase_ids:
            return set()
        dnc_csv = ",".join(DNC_STATUSES)
        pids_csv = ",".join(str(x) for x in prior_phase_ids)
        rows = await sb.select_all(
            token,
            "phase_leads",
            {
                "phase_id": f"in.({pids_csv})",
                "call_status": f"in.({dnc_csv})",
                "select": "lead_id",
            },
        )
        return {int(r["lead_id"]) for r in rows if r.get("lead_id") is not None}
    except Exception:
        return set()


async def _query_phase_leads(
    token: str,
    *,
    phase_id: int,
    search: str = "",
    coaching_center: str = "",
    school: str = "",
    grade: str = "",
    group_name: str = "",
    number_status: str = "",
    call_status: str = "",
    prev_status: str = "",
    assigned_to: str = "",
    campaign_id: int | None = None,
    duplicates_only: bool = False,
    followups_only: bool = False,
    queue_filter: str = "",
    sort_by: str = "id",
    sort_dir: str = "asc",
) -> list[dict[str, Any]]:
    params: list[tuple[str, str]] = [
        ("select", "*,lead:leads!inner(*)"),
        ("phase_id", f"eq.{phase_id}"),
        ("order", "id.asc"),
    ]
    if assigned_to == "unassigned":
        params.append(("assigned_to", "is.null"))
    elif assigned_to:
        params.append(("assigned_to", f"eq.{assigned_to}"))
    if call_status:
        params.append(("call_status", f"eq.{call_status}"))
    if followups_only:
        params.append(("next_followup_at", "not.is.null"))
    if coaching_center:
        params.append(("lead.coaching_center", f"eq.{coaching_center}"))
    if school:
        params.append(("lead.school", f"eq.{school}"))
    if grade:
        params.append(("lead.grade", f"eq.{grade}"))
    if group_name:
        params.append(("lead.group_name", f"eq.{group_name}"))
    if number_status:
        params.append(("lead.number_status", f"eq.{number_status}"))
    if campaign_id is not None:
        params.append(("lead.campaign_id", f"eq.{campaign_id}"))
    if duplicates_only:
        params.append(("lead.duplicate_number", "eq.true"))

    if queue_filter == "to_call":
        if not number_status:
            params.append(("lead.number_status", "eq.Valid"))
        if not call_status:
            params.append(("call_status", f"in.({','.join(TO_CALL_STATUSES)})"))
    elif queue_filter == "completed":
        if not call_status:
            params.append(("call_status", f"in.({','.join(COMPLETED_STATUSES)})"))
    elif queue_filter == "needs_fix":
        if not number_status:
            params.append(("lead.number_status", f"in.({','.join(NEEDS_FIX_NUMBER_STATUSES)})"))

    raw_rows = await sb.select_all(token, "phase_leads", params)
    merged = [_merge_phase_lead_row(r) for r in raw_rows]

    if queue_filter == "callbacks":
        merged = [
            r for r in merged
            if r.get("call_status") == "Callback" or r.get("next_followup_at")
        ]

    # Exclude leads marked Not Interested / Switched Off / Wrong Number / Admitted in earlier phases from the To-Call calling list
    if queue_filter == "to_call" and prev_status not in DNC_STATUSES:
        prior_dnc_ids = await _get_prior_dnc_lead_ids(token, phase_id)
        if prior_dnc_ids:
            merged = [r for r in merged if int(r["id"]) not in prior_dnc_ids]

    # Attach previous phases before filtering if prev_status or search is active
    if prev_status or search.strip():
        await _attach_phase_history_to_leads(token, merged, current_phase_id=phase_id)

    if prev_status:
        merged = [
            r for r in merged
            if any(p.get("call_status") == prev_status for p in (r.get("previous_phases") or []))
        ]

    if search.strip():
        q = search.strip().lower()
        merged = [
            r for r in merged
            if q in str(r.get("name") or "").lower()
            or q in str(r.get("number") or "").lower()
            or q in str(r.get("number_raw") or "").lower()
            or q in str(r.get("comment") or "").lower()
            or q in str(r.get("master_comment") or "").lower()
            or q in str(r.get("school") or "").lower()
            or any(q in str(p.get("comment") or "").lower() for p in (r.get("previous_phases") or []))
        ]

    reverse = sort_dir.lower() == "desc"

    def _sort_key(item: dict[str, Any]):
        v = item.get(sort_by)
        if v is None or v == "":
            return (1, "")
        return (0, v.lower() if isinstance(v, str) else v)

    if sort_by and sort_by != "id":
        merged.sort(key=lambda r: (0 if r.get(sort_by) not in (None, "") else 1, str(r.get(sort_by) or "").lower(), r.get("id") or 0), reverse=reverse)
    elif reverse:
        merged.sort(key=lambda r: r.get("id") or 0, reverse=True)
    return merged


async def _chunked_assign_phase_leads(
    token: str,
    phase_lead_ids: list[int],
    assigned_to: str | None,
    chunk_size: int = 150,
) -> int:
    updated = 0
    for i in range(0, len(phase_lead_ids), chunk_size):
        chunk = phase_lead_ids[i : i + chunk_size]
        if not chunk:
            continue
        ids_csv = ",".join(str(x) for x in chunk)
        res = await sb.update(
            token,
            "phase_leads",
            {"id": f"in.({ids_csv})"},
            {"assigned_to": assigned_to},
        )
        updated += len(res)
    return updated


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
    queue_filter: str = "",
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

    or_clauses: list[str] = []
    if queue_filter == "to_call":
        if not number_status:
            params.append(("number_status", "eq.Valid"))
        if not call_status:
            params.append(("call_status", f"in.({','.join(TO_CALL_STATUSES)})"))
    elif queue_filter == "completed":
        if not call_status:
            params.append(("call_status", f"in.({','.join(COMPLETED_STATUSES)})"))
    elif queue_filter == "needs_fix":
        if not number_status:
            params.append(("number_status", f"in.({','.join(NEEDS_FIX_NUMBER_STATUSES)})"))
    elif queue_filter == "callbacks":
        or_clauses.append("or(call_status.eq.Callback,next_followup_at.not.is.null)")

    if search.strip():
        q = search.strip().replace(",", " ").replace("(", "").replace(")", "")
        or_clauses.append(
            f"or(name.ilike.*{q}*,number.ilike.*{q}*,number_raw.ilike.*{q}*,comment.ilike.*{q}*,school.ilike.*{q}*)"
        )

    if len(or_clauses) == 1:
        # Strip leading "or" wrapper for top-level PostgREST or=(...)
        params.append(("or", or_clauses[0][2:]))
    elif len(or_clauses) > 1:
        params.append(("and", f"({','.join(or_clauses)})"))

    return params


async def _chunked_assign_ids(
    token: str,
    lead_ids: list[int],
    assigned_to: str | None,
    chunk_size: int = 150,
) -> int:
    updated = 0
    for i in range(0, len(lead_ids), chunk_size):
        chunk = lead_ids[i : i + chunk_size]
        if not chunk:
            continue
        ids_csv = ",".join(str(x) for x in chunk)
        res = await sb.update(
            token,
            "leads",
            {"id": f"in.({ids_csv})"},
            {"assigned_to": assigned_to},
        )
        updated += len(res)
    return updated


def _build_assignment_filter_params(body: AssignmentFilter) -> list[tuple[str, str]]:
    params: list[tuple[str, str]] = [("select", "id")]
    if body.scope == "unassigned":
        params.append(("assigned_to", "is.null"))
    elif body.scope == "caller" and body.source_caller_id:
        params.append(("assigned_to", f"eq.{body.source_caller_id}"))
    if body.campaign_id is not None:
        params.append(("campaign_id", f"eq.{body.campaign_id}"))
    if body.school:
        params.append(("school", f"eq.{body.school}"))
    if body.grade:
        params.append(("grade", f"eq.{body.grade}"))
    if body.coaching_center:
        params.append(("coaching_center", f"eq.{body.coaching_center}"))
    if body.valid_only:
        params.append(("number_status", "eq.Valid"))
    if body.pending_only:
        params.append(("call_status", f"in.({','.join(TO_CALL_STATUSES)})"))
    return params


# ── Health & Public Config ────────────────────────────────────────────────────

APK_VERSION = "1.0.3"
APK_FILENAME = f"AutoKal-Caller-v{APK_VERSION}.apk"
APK_RELEASE_URL = (
    f"https://github.com/faiyazzrahman/AutoKal/releases/download/v{APK_VERSION}/{APK_FILENAME}"
)


@app.get("/api/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "supabase_url": settings.SUPABASE_URL,
        "demo_csv_available": settings.DEMO_CSV_PATH.exists(),
        "apk_version": APK_VERSION,
        "apk_download_url": "/api/download/apk",
    }


@app.get("/api/download/apk")
async def download_android_apk():
    """Download the latest AutoKal Android Caller APK from GitHub Releases CDN (or local build)."""
    if APK_RELEASE_URL:
        return RedirectResponse(url=APK_RELEASE_URL, status_code=302)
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
    ck = f"team:{auth.user_id}:{auth.role}"
    cached = data_cache.get(ck)
    if cached is not None:
        return cached
    try:
        profiles, _ = await sb.select(
            auth.token,
            "profiles",
            {"select": "*", "order": "created_at.asc"},
        )
        res = {"members": profiles, "is_admin": auth.is_admin}
        data_cache.set(ck, res, ttl_seconds=30.0)
        return res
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


@app.delete("/api/team/{member_id}")
async def remove_team_member(
    member_id: str,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    if member_id == auth.user_id:
        raise HTTPException(status_code=400, detail="You cannot remove your own account")
    try:
        result = await sb.rpc(auth.token, "remove_team_member", {"p_member_id": member_id})
        return result if isinstance(result, dict) else {"removed": True, "member_id": member_id}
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


# ── Call Phases (Multi-Phase Calling Engine) ──────────────────────────────────

async def _resolve_enroll_candidates(
    token: str,
    body: PhaseEnrollFilter,
) -> tuple[list[dict[str, Any]], int]:
    """Resolve leads eligible for enrollment into a call phase.

    Returns (candidates, already_enrolled_excluded_count) where each candidate has:
      {"lead_id": int, "assigned_to": str | None, "school": str, "grade": str, "call_status": str}
    """
    existing_in_target: set[int] = set()
    if body.exclude_phase_id is not None:
        ex_rows = await sb.select_all(
            token,
            "phase_leads",
            {"phase_id": f"eq.{body.exclude_phase_id}", "select": "lead_id"},
        )
        existing_in_target = {int(r["lead_id"]) for r in ex_rows if r.get("lead_id") is not None}

    allowed_statuses = set(body.call_statuses or [])
    dnc_block = set(DNC_STATUSES) - allowed_statuses if body.exclude_dnc else set()

    # Also collect any leads that hit a DNC/skip status in ANY prior phase so they are auto-skipped
    prior_dnc_lead_ids: set[int] = set()
    if dnc_block:
        dnc_csv = ",".join(sorted(dnc_block))
        dnc_pl_rows = await sb.select_all(
            token,
            "phase_leads",
            {"call_status": f"in.({dnc_csv})", "select": "lead_id"},
        )
        prior_dnc_lead_ids = {int(r["lead_id"]) for r in dnc_pl_rows if r.get("lead_id") is not None}

    raw_items: list[dict[str, Any]] = []
    if body.lead_ids:
        rows: list[dict[str, Any]] = []
        for i in range(0, len(body.lead_ids), 150):
            chunk = body.lead_ids[i : i + 150]
            ids_csv = ",".join(str(x) for x in chunk)
            part, _ = await sb.select(
                token,
                "leads",
                {
                    "id": f"in.({ids_csv})",
                    "select": "id,school,grade,coaching_center,campaign_id,number_status,call_status,assigned_to",
                    "limit": "1000",
                },
            )
            rows.extend(part)
        for r in rows:
            raw_items.append(
                {
                    "lead_id": int(r["id"]),
                    "assigned_to": r.get("assigned_to"),
                    "school": r.get("school") or "",
                    "grade": r.get("grade") or "",
                    "number_status": r.get("number_status") or "",
                    "call_status": r.get("call_status") or "Pending",
                    "master_status": r.get("call_status") or "Pending",
                }
            )
    elif body.source_phase_id is not None:
        params: list[tuple[str, str]] = [
            ("select", "lead_id,assigned_to,call_status,lead:leads!inner(id,school,grade,coaching_center,campaign_id,number_status,call_status)"),
            ("phase_id", f"eq.{body.source_phase_id}"),
            ("order", "id.asc"),
        ]
        if body.campaign_id is not None:
            params.append(("lead.campaign_id", f"eq.{body.campaign_id}"))
        if body.school:
            params.append(("lead.school", f"eq.{body.school}"))
        if body.grade:
            params.append(("lead.grade", f"eq.{body.grade}"))
        if body.coaching_center:
            params.append(("lead.coaching_center", f"eq.{body.coaching_center}"))
        if body.valid_only:
            params.append(("lead.number_status", "eq.Valid"))
        rows = await sb.select_all(token, "phase_leads", params)
        for r in rows:
            lead = r.get("lead") or {}
            raw_items.append(
                {
                    "lead_id": int(r["lead_id"]),
                    "assigned_to": r.get("assigned_to"),
                    "school": lead.get("school") or "",
                    "grade": lead.get("grade") or "",
                    "number_status": lead.get("number_status") or "",
                    "call_status": r.get("call_status") or "Pending",
                    "master_status": lead.get("call_status") or "Pending",
                }
            )
    else:
        params = [
            ("select", "id,school,grade,coaching_center,campaign_id,number_status,call_status,assigned_to"),
            ("order", "id.asc"),
        ]
        if body.campaign_id is not None:
            params.append(("campaign_id", f"eq.{body.campaign_id}"))
        if body.school:
            params.append(("school", f"eq.{body.school}"))
        if body.grade:
            params.append(("grade", f"eq.{body.grade}"))
        if body.coaching_center:
            params.append(("coaching_center", f"eq.{body.coaching_center}"))
        if body.valid_only:
            params.append(("number_status", "eq.Valid"))
        rows = await sb.select_all(token, "leads", params)
        for r in rows:
            raw_items.append(
                {
                    "lead_id": int(r["id"]),
                    "assigned_to": r.get("assigned_to"),
                    "school": r.get("school") or "",
                    "grade": r.get("grade") or "",
                    "number_status": r.get("number_status") or "",
                    "call_status": r.get("call_status") or "Pending",
                    "master_status": r.get("call_status") or "Pending",
                }
            )

    candidates: list[dict[str, Any]] = []
    seen_ids: set[int] = set()
    already_excluded = 0
    for item in raw_items:
        lid = item["lead_id"]
        if lid in seen_ids:
            continue
        seen_ids.add(lid)
        if body.valid_only and item["number_status"] != "Valid":
            continue
        if allowed_statuses and item["call_status"] not in allowed_statuses:
            continue
        if dnc_block and (
            item["call_status"] in dnc_block
            or item["master_status"] in dnc_block
            or lid in prior_dnc_lead_ids
        ):
            continue
        if lid in existing_in_target:
            already_excluded += 1
            continue
        candidates.append(item)

    return candidates, already_excluded


@app.get("/api/phases")
async def list_phases(
    include_archived: bool = Query(default=False),
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    ck = f"phases:{auth.user_id}:{auth.role}:{int(include_archived)}"
    cached = data_cache.get(ck)
    if cached is not None:
        return cached
    try:
        p_params: dict[str, str] = {"select": "*", "order": "phase_number.asc,created_at.desc"}
        if not include_archived:
            p_params["status"] = "neq.archived"
        phases, _ = await sb.select(auth.token, "call_phases", p_params)
        pl_params: dict[str, str] = {
            "select": "phase_id,lead_id,assigned_to,call_status,attempts,next_followup_at,lead:leads(number_status)",
        }
        if not auth.is_admin:
            pl_params["assigned_to"] = f"eq.{auth.user_id}"
        pl_rows = await sb.select_all(auth.token, "phase_leads", pl_params)
        # Build prior-phase DNC sets per phase so `to_call` excludes leads skipped in earlier phases
        phase_num_map = {int(p["id"]): int(p.get("phase_number") or 1) for p in phases}
        dnc_by_phase: dict[int, set[int]] = {}
        try:
            dnc_all = await sb.select_all(
                auth.token,
                "phase_leads",
                {"call_status": f"in.({','.join(DNC_STATUSES)})", "select": "phase_id,lead_id"},
            )
            for dr in dnc_all:
                if dr.get("phase_id") is not None and dr.get("lead_id") is not None:
                    dnc_by_phase.setdefault(int(dr["phase_id"]), set()).add(int(dr["lead_id"]))
        except Exception:
            dnc_by_phase = {}

        prior_dnc_for_phase: dict[int, set[int]] = {}
        for pid, pnum in phase_num_map.items():
            blocked: set[int] = set()
            for other_pid, other_leads in dnc_by_phase.items():
                other_num = phase_num_map.get(other_pid, 1)
                if other_pid != pid and (other_num < pnum or (other_num == pnum and other_pid < pid)):
                    blocked.update(other_leads)
            prior_dnc_for_phase[pid] = blocked

        stats: dict[int, dict[str, int]] = {}
        for r in pl_rows:
            pid = r.get("phase_id")
            if pid is None:
                continue
            pid_int = int(pid)
            st_box = stats.setdefault(
                pid_int,
                {
                    "total": 0,
                    "to_call": 0,
                    "callbacks": 0,
                    "called": 0,
                    "interested": 0,
                    "admitted": 0,
                    "completed": 0,
                    "unassigned": 0,
                },
            )
            st = r.get("call_status") or "Pending"
            lead_obj = r.get("lead") or {}
            is_valid = lead_obj.get("number_status") == "Valid"
            lid_val = r.get("lead_id")
            is_prior_dnc = lid_val is not None and int(lid_val) in prior_dnc_for_phase.get(pid_int, set())
            st_box["total"] += 1
            if is_valid and st in TO_CALL_STATUSES and not is_prior_dnc:
                st_box["to_call"] += 1
            if st == "Callback" or r.get("next_followup_at"):
                st_box["callbacks"] += 1
            if int(r.get("attempts") or 0) > 0 or st != "Pending":
                st_box["called"] += 1
            if st in ("Interested", "Admitted"):
                st_box["interested"] += 1
            if st == "Admitted":
                st_box["admitted"] += 1
            if st in COMPLETED_STATUSES:
                st_box["completed"] += 1
            if r.get("assigned_to") is None:
                st_box["unassigned"] += 1

        status_rank = {"active": 0, "paused": 1, "completed": 2, "archived": 3}
        enriched = []
        for p in phases:
            st_box = stats.get(
                int(p["id"]),
                {
                    "total": 0,
                    "to_call": 0,
                    "callbacks": 0,
                    "called": 0,
                    "interested": 0,
                    "admitted": 0,
                    "completed": 0,
                    "unassigned": 0,
                },
            )
            total = st_box["total"]
            pct = round((st_box["completed"] / total) * 100) if total else 0
            enriched.append({**p, **st_box, "progress_pct": pct})

        enriched.sort(key=lambda x: (status_rank.get(x.get("status", "active"), 9), x.get("phase_number", 1), -int(x["id"])))
        res = {"phases": enriched}
        data_cache.set(ck, res, ttl_seconds=20.0)
        return res
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/phases")
async def create_phase(body: PhaseCreate, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    try:
        rows = await sb.insert(
            auth.token,
            "call_phases",
            {
                "name": body.name.strip(),
                "phase_number": body.phase_number,
                "description": body.description.strip(),
                "script_note": body.script_note.strip(),
                "status": body.status,
                "color": body.color.strip() or "#4f46e5",
                "created_by": auth.user_id,
            },
        )
        return {"phase": rows[0]}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.patch("/api/phases/{phase_id}")
async def update_phase(
    phase_id: int,
    body: PhaseUpdate,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    updates = {k: v for k, v in body.model_dump(exclude_unset=True).items() if v is not None}
    if not updates:
        raise HTTPException(status_code=400, detail="No fields to update")
    try:
        rows = await sb.update(auth.token, "call_phases", {"id": f"eq.{phase_id}"}, updates)
        if not rows:
            raise HTTPException(status_code=404, detail="Phase not found")
        return {"phase": rows[0]}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.delete("/api/phases/{phase_id}")
async def delete_phase(phase_id: int, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    try:
        deleted = await sb.delete(auth.token, "call_phases", {"id": f"eq.{phase_id}"})
        return {"deleted": len(deleted)}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/phases/preview-enroll")
async def preview_phase_enroll(
    body: PhaseEnrollFilter,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    try:
        candidates, excluded = await _resolve_enroll_candidates(auth.token, body)
        by_school: dict[str, int] = {}
        for c in candidates:
            s = c["school"] or "Not Specified"
            by_school[s] = by_school.get(s, 0) + 1
        top_schools = [
            {"school": k, "count": v}
            for k, v in sorted(by_school.items(), key=lambda x: -x[1])[:5]
        ]
        return {
            "matching_count": len(candidates),
            "already_enrolled_excluded": excluded,
            "top_schools": top_schools,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/phases/{phase_id}/enroll")
async def enroll_phase_leads(
    phase_id: int,
    body: PhaseEnrollRequest,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    try:
        body_with_ex = body.model_copy(update={"exclude_phase_id": phase_id})
        candidates, excluded = await _resolve_enroll_candidates(auth.token, body_with_ex)
        if not candidates:
            return {"enrolled": 0, "already_enrolled_excluded": excluded}

        rr_targets: list[str] = []
        if body.assign_mode == "even_split":
            rr_targets = [u for u in body.caller_ids if u]
            if not rr_targets:
                profs, _ = await sb.select(
                    auth.token,
                    "profiles",
                    {"select": "id,role,is_active", "order": "created_at.asc"},
                )
                rr_targets = [p["id"] for p in profs if p.get("is_active", True) and p.get("role") == "caller"]
                if not rr_targets:
                    rr_targets = [p["id"] for p in profs if p.get("is_active", True)]

        # Preserve existing master status/notes when enrolling into Phase 1 from master leads
        target_ph_rows, _ = await sb.select(
            auth.token,
            "call_phases",
            {"id": f"eq.{phase_id}", "select": "id,phase_number", "limit": "1"},
        )
        is_phase_one = bool(target_ph_rows and int(target_ph_rows[0].get("phase_number") or 1) == 1)
        preserve_master = is_phase_one and body.source_phase_id is None
        master_details: dict[int, dict[str, Any]] = {}
        if preserve_master:
            cand_ids = [c["lead_id"] for c in candidates]
            for i in range(0, len(cand_ids), 150):
                chunk = cand_ids[i : i + 150]
                m_rows, _ = await sb.select(
                    auth.token,
                    "leads",
                    {
                        "id": f"in.({','.join(str(x) for x in chunk)})",
                        "select": "id,call_status,attempts,comment,next_followup_at,last_called_at",
                        "limit": "1000",
                    },
                )
                for mr in m_rows:
                    master_details[int(mr["id"])] = mr

        rows_to_insert: list[dict[str, Any]] = []
        for idx, c in enumerate(candidates):
            assignee: str | None = None
            if body.assign_mode == "keep":
                assignee = c.get("assigned_to")
            elif body.assign_mode == "single":
                assignee = body.target_user_id or None
            elif body.assign_mode == "even_split" and rr_targets:
                assignee = rr_targets[idx % len(rr_targets)]
            md = master_details.get(c["lead_id"], {}) if preserve_master else {}
            rows_to_insert.append(
                {
                    "phase_id": phase_id,
                    "lead_id": c["lead_id"],
                    "assigned_to": assignee,
                    "call_status": md.get("call_status") or "Pending",
                    "attempts": int(md.get("attempts") or 0),
                    "comment": md.get("comment") or "",
                    "next_followup_at": md.get("next_followup_at"),
                    "last_called_at": md.get("last_called_at"),
                    "added_by": auth.user_id,
                }
            )

        inserted = await sb.insert(auth.token, "phase_leads", rows_to_insert, chunk_size=200)
        return {
            "enrolled": len(inserted),
            "already_enrolled_excluded": excluded,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.delete("/api/phases/{phase_id}/leads/{lead_id}")
async def remove_lead_from_phase(
    phase_id: int,
    lead_id: int,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    try:
        deleted = await sb.delete(
            auth.token,
            "phase_leads",
            {"phase_id": f"eq.{phase_id}", "lead_id": f"eq.{lead_id}"},
        )
        return {"deleted": len(deleted)}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.get("/api/leads/{lead_id}/phases")
async def get_lead_phase_journey(
    lead_id: int,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    """Return a lead's complete multi-phase journey and global DNC/status warnings."""
    try:
        pl_rows, _ = await sb.select(
            auth.token,
            "phase_leads",
            {
                "lead_id": f"eq.{lead_id}",
                "select": "id,phase_id,assigned_to,call_status,attempts,comment,next_followup_at,last_called_at,updated_at,phase:call_phases(id,name,phase_number,status,color)",
                "order": "created_at.asc",
            },
        )
        journey = []
        dnc_flags: set[str] = set()
        for r in pl_rows:
            ph = r.get("phase") or {}
            st = r.get("call_status") or "Pending"
            if st in DNC_STATUSES:
                dnc_flags.add(st)
            journey.append(
                {
                    "phase_lead_id": r["id"],
                    "phase_id": r["phase_id"],
                    "phase_name": ph.get("name") or f"Phase {r['phase_id']}",
                    "phase_number": ph.get("phase_number") or 1,
                    "phase_status": ph.get("status") or "active",
                    "color": ph.get("color") or "#4f46e5",
                    "call_status": st,
                    "attempts": int(r.get("attempts") or 0),
                    "comment": r.get("comment") or "",
                    "assigned_to": r.get("assigned_to"),
                    "next_followup_at": r.get("next_followup_at"),
                    "last_called_at": r.get("last_called_at"),
                }
            )
        journey.sort(key=lambda x: (x["phase_number"], x["phase_id"]))
        return {
            "journey": journey,
            "dnc_flags": sorted(dnc_flags),
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


# ── Leads CRUD, Search, Bulk Assign & CSV Import/Export ───────────────────────

@app.get("/api/leads/filters")
async def get_lead_filters(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    ck = f"filters:{auth.user_id}:{auth.role}"
    cached = data_cache.get(ck)
    if cached is not None:
        return cached
    try:
        rows = await sb.select_all(
            auth.token,
            "leads",
            {"select": "coaching_center,school,grade,group_name,number_status,call_status"},
        )
        campaigns, _ = await sb.select(
            auth.token,
            "campaigns",
            {"select": "id,name,source_file", "order": "created_at.desc"},
        )
        res = {
            "coaching_centers": sorted({r["coaching_center"] for r in rows if r.get("coaching_center")}),
            "schools": sorted({r["school"] for r in rows if r.get("school")}),
            "grades": sorted({r["grade"] for r in rows if r.get("grade")}),
            "groups": sorted({r["group_name"] for r in rows if r.get("group_name")}),
            "number_statuses": ["Valid", "Manual Input Needed", "Missing", "Invalid"],
            "call_statuses": sorted(VALID_CALL_STATUSES),
            "campaigns": campaigns,
        }
        data_cache.set(ck, res, ttl_seconds=45.0)
        return res
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.get("/api/leads/queue-counts")
async def get_queue_counts(
    assigned_to: str = "",
    phase_id: int | None = None,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    """Fast queue-pill counts for the caller/admin calling workspace (global or phase-scoped)."""
    ck = f"qcounts:{auth.user_id}:{auth.role}:{assigned_to}:{phase_id}"
    cached = data_cache.get(ck)
    if cached is not None:
        return cached
    try:
        if phase_id is not None:
            qc_params: dict[str, str] = {
                "phase_id": f"eq.{phase_id}",
                "select": "id,lead_id,assigned_to,call_status,next_followup_at,last_called_at,lead:leads!inner(number_status)",
            }
            if not auth.is_admin:
                qc_params["assigned_to"] = f"eq.{auth.user_id}"
            raw_pl = await sb.select_all(auth.token, "phase_leads", qc_params)
            prior_dnc_ids = await _get_prior_dnc_lead_ids(auth.token, phase_id)
            rows = [
                {
                    "id": r["id"],
                    "lead_id": r.get("lead_id"),
                    "assigned_to": r.get("assigned_to"),
                    "number_status": (r.get("lead") or {}).get("number_status") or "",
                    "call_status": r.get("call_status") or "Pending",
                    "next_followup_at": r.get("next_followup_at"),
                    "last_called_at": r.get("last_called_at"),
                    "prior_dnc": r.get("lead_id") is not None and int(r["lead_id"]) in prior_dnc_ids,
                }
                for r in raw_pl
            ]
        else:
            rows = await sb.select_all(
                auth.token,
                "leads",
                {
                    "select": "id,assigned_to,number_status,call_status,next_followup_at,last_called_at",
                },
            )
        today_str = datetime.now(timezone.utc).date().isoformat()
        unassigned_total = 0
        unassigned_valid = 0
        my_to_call = 0
        my_called_today = 0

        scoped: list[dict[str, Any]] = []
        for r in rows:
            uid = r.get("assigned_to")
            is_valid = r.get("number_status") == "Valid"
            st = r.get("call_status") or "Pending"
            is_prior_dnc = bool(r.get("prior_dnc"))
            if uid is None:
                unassigned_total += 1
                if is_valid and st in TO_CALL_STATUSES and not is_prior_dnc:
                    unassigned_valid += 1
            if uid == auth.user_id:
                if is_valid and st in TO_CALL_STATUSES and not is_prior_dnc:
                    my_to_call += 1
                if (r.get("last_called_at") or "").startswith(today_str):
                    my_called_today += 1

            # Determine if row belongs to active view scope
            if auth.is_admin:
                if assigned_to == "unassigned":
                    if uid is not None:
                        continue
                elif assigned_to == "mine":
                    if uid != auth.user_id:
                        continue
                elif assigned_to:
                    if uid != assigned_to:
                        continue
            scoped.append(r)

        to_call = 0
        callbacks = 0
        completed = 0
        needs_fix = 0
        for r in scoped:
            st = r.get("call_status") or "Pending"
            ns = r.get("number_status") or ""
            is_prior_dnc = bool(r.get("prior_dnc"))
            if ns == "Valid" and st in TO_CALL_STATUSES and not is_prior_dnc:
                to_call += 1
            if st == "Callback" or r.get("next_followup_at"):
                callbacks += 1
            if st in COMPLETED_STATUSES:
                completed += 1
            if ns in NEEDS_FIX_NUMBER_STATUSES:
                needs_fix += 1

        res = {
            "all": len(scoped),
            "to_call": to_call,
            "callbacks": callbacks,
            "completed": completed,
            "needs_fix": needs_fix,
            "unassigned_total": unassigned_total,
            "unassigned_valid": unassigned_valid,
            "my_to_call": my_to_call,
            "my_called_today": my_called_today,
        }
        data_cache.set(ck, res, ttl_seconds=15.0)
        return res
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
    prev_status: str = "",
    assigned_to: str = "",
    campaign_id: int | None = None,
    phase_id: int | None = None,
    duplicates_only: bool = False,
    followups_only: bool = False,
    queue_filter: str = "",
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
    effective_assigned = (
        auth.user_id if (not auth.is_admin and phase_id is not None) else (auth.user_id if assigned_to == "mine" else assigned_to)
    )

    if phase_id is not None:
        try:
            merged = await _query_phase_leads(
                auth.token,
                phase_id=phase_id,
                search=search,
                coaching_center=coaching_center,
                school=school,
                grade=grade,
                group_name=group_name,
                number_status=number_status,
                call_status=call_status,
                prev_status=prev_status,
                assigned_to=effective_assigned,
                campaign_id=campaign_id,
                duplicates_only=duplicates_only,
                followups_only=followups_only,
                queue_filter=queue_filter,
                sort_by=col,
                sort_dir=direction,
            )
            page_rows = merged[offset : offset + limit]
            if page_rows and "phase_history" not in page_rows[0]:
                await _attach_phase_history_to_leads(auth.token, page_rows, current_phase_id=phase_id)
            return {
                "leads": page_rows,
                "total": len(merged),
                "limit": limit,
                "offset": offset,
                "phase_id": phase_id,
            }
        except SupabaseAPIError as exc:
            raise _handle_sb_error(exc)

    params = _build_lead_filter_params(
        search=search,
        coaching_center=coaching_center,
        school=school,
        grade=grade,
        group_name=group_name,
        number_status=number_status,
        call_status=call_status,
        assigned_to=effective_assigned,
        campaign_id=campaign_id,
        duplicates_only=duplicates_only,
        followups_only=followups_only,
        queue_filter=queue_filter,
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
        await _attach_phase_history_to_leads(auth.token, rows, current_phase_id=None)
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
        created_lead = inserted[0]
        if is_duplicate and normalized:
            await sb.update(
                auth.token,
                "leads",
                {"number": f"eq.{normalized}"},
                {"duplicate_number": True},
            )
        # Auto-enroll new manual leads into Phase 1 so every number starts in Phase 1
        try:
            p1_rows, _ = await sb.select(
                auth.token,
                "call_phases",
                {"phase_number": "eq.1", "status": "neq.archived", "order": "id.asc", "limit": "1", "select": "id"},
            )
            if p1_rows:
                await sb.insert(
                    auth.token,
                    "phase_leads",
                    {
                        "phase_id": p1_rows[0]["id"],
                        "lead_id": created_lead["id"],
                        "assigned_to": assigned_to,
                        "call_status": call_status,
                        "attempts": 0,
                        "comment": body.comment.strip(),
                        "next_followup_at": body.next_followup_at or None,
                        "added_by": auth.user_id,
                    },
                )
        except Exception:
            pass
        return {"lead": created_lead}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.patch("/api/leads/{lead_id}")
async def update_lead(
    lead_id: int,
    body: LeadUpdate,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    raw_updates = body.model_dump(exclude_unset=True)
    phase_id = raw_updates.pop("phase_id", None)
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
        if phase_id is not None:
            phase_fields = {"call_status", "comment", "next_followup_at", "assigned_to", "attempts"}
            pl_updates = {k: v for k, v in updates.items() if k in phase_fields}
            # Sync core identity + latest status/followup onto master lead, but keep master comment/assigned_to untouched if phase-scoped
            lead_updates = {
                k: v for k, v in updates.items()
                if k not in ("comment", "assigned_to", "attempts")
            }

            pl_row = None
            if pl_updates:
                pl_rows = await sb.update(
                    auth.token,
                    "phase_leads",
                    {"phase_id": f"eq.{phase_id}", "lead_id": f"eq.{lead_id}"},
                    pl_updates,
                )
                pl_row = pl_rows[0] if pl_rows else None

            if lead_updates:
                rows = await sb.update(auth.token, "leads", {"id": f"eq.{lead_id}"}, lead_updates)
            else:
                rows, _ = await sb.select(auth.token, "leads", {"id": f"eq.{lead_id}", "select": "*"})

            if not rows:
                raise HTTPException(status_code=404, detail="Lead not found or access denied")

            if pl_row is None:
                fetched_pl, _ = await sb.select(
                    auth.token,
                    "phase_leads",
                    {"phase_id": f"eq.{phase_id}", "lead_id": f"eq.{lead_id}", "select": "*", "limit": "1"},
                )
                pl_row = fetched_pl[0] if fetched_pl else None

            if pl_row:
                pl_row["lead"] = rows[0]
                merged_res = _merge_phase_lead_row(pl_row)
                await _attach_phase_history_to_leads(auth.token, [merged_res], current_phase_id=phase_id)
                return {"lead": merged_res}
            return {"lead": rows[0]}

        rows = await sb.update(auth.token, "leads", {"id": f"eq.{lead_id}"}, updates)
        if not rows:
            raise HTTPException(status_code=404, detail="Lead not found or access denied")
        await _attach_phase_history_to_leads(auth.token, rows, current_phase_id=None)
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
    try:
        deleted_total = 0
        for i in range(0, len(body.lead_ids), 150):
            chunk = body.lead_ids[i : i + 150]
            ids_csv = ",".join(str(x) for x in chunk)
            deleted = await sb.delete(auth.token, "leads", {"id": f"in.({ids_csv})"})
            deleted_total += len(deleted)
        return {"deleted": deleted_total}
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
        if body.phase_id is not None:
            pl_ids: list[int] = []
            for i in range(0, len(body.lead_ids), 150):
                chunk = body.lead_ids[i : i + 150]
                ids_csv = ",".join(str(x) for x in chunk)
                pl_rows, _ = await sb.select(
                    auth.token,
                    "phase_leads",
                    {"phase_id": f"eq.{body.phase_id}", "lead_id": f"in.({ids_csv})", "select": "id,lead_id", "limit": "1000"},
                )
                pl_ids.extend(r["id"] for r in pl_rows)
            updated_count = 0
            if body.round_robin_user_ids:
                targets = [u for u in body.round_robin_user_ids if u]
                if not targets:
                    raise HTTPException(status_code=400, detail="No valid callers selected")
                buckets: dict[str, list[int]] = {u: [] for u in targets}
                for idx, pl_id in enumerate(pl_ids):
                    buckets[targets[idx % len(targets)]].append(pl_id)
                for uid, ids in buckets.items():
                    if ids:
                        updated_count += await _chunked_assign_phase_leads(auth.token, ids, uid)
            else:
                updated_count = await _chunked_assign_phase_leads(auth.token, pl_ids, body.assigned_to)
            return {"updated": updated_count}

        updated_count = 0
        if body.round_robin_user_ids:
            targets = [u for u in body.round_robin_user_ids if u]
            if not targets:
                raise HTTPException(status_code=400, detail="No valid callers selected")
            buckets = {u: [] for u in targets}
            for idx, lead_id in enumerate(body.lead_ids):
                buckets[targets[idx % len(targets)]].append(lead_id)
            for uid, ids in buckets.items():
                if ids:
                    updated_count += await _chunked_assign_ids(auth.token, ids, uid)
        else:
            updated_count = await _chunked_assign_ids(auth.token, body.lead_ids, body.assigned_to)
        return {"updated": updated_count}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


# ── Smart Call Assignment Hub (Admin) ─────────────────────────────────────────

@app.get("/api/assignments/overview")
async def assignments_overview(
    phase_id: int | None = None,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    ck = f"assign_overview:{auth.user_id}:{phase_id}"
    cached = data_cache.get(ck)
    if cached is not None:
        return cached
    try:
        phases_coro = sb.select(
            auth.token,
            "call_phases",
            {"select": "id,name,phase_number,status,color", "status": "neq.archived", "order": "phase_number.asc,created_at.desc"},
        )
        campaigns_coro = sb.select(
            auth.token,
            "campaigns",
            {"select": "id,name,source_file,created_at", "order": "created_at.desc"},
        )
        profiles_coro = sb.select(
            auth.token,
            "profiles",
            {"select": "id,full_name,email,role,is_active", "order": "created_at.asc"},
        )
        devices_coro = sb.select(
            auth.token,
            "devices",
            {"select": "id,user_id,device_name,status,last_seen_at", "order": "last_seen_at.desc"},
        )
        if phase_id is not None:
            raw_pl_coro = sb.select_all(
                auth.token,
                "phase_leads",
                {
                    "phase_id": f"eq.{phase_id}",
                    "select": "id,lead_id,assigned_to,call_status,attempts,lead:leads!inner(campaign_id,coaching_center,school,grade,number_status)",
                },
            )
            prior_dnc_coro = _get_prior_dnc_lead_ids(auth.token, phase_id)
            raw_pl, prior_dnc_ids, (phases_raw, _), (campaigns, _), (profiles, _), (devices_raw, _) = await asyncio.gather(
                raw_pl_coro, prior_dnc_coro, phases_coro, campaigns_coro, profiles_coro, devices_coro
            )
            leads = [
                {
                    "id": r["id"],
                    "lead_id": r["lead_id"],
                    "campaign_id": (r.get("lead") or {}).get("campaign_id"),
                    "coaching_center": (r.get("lead") or {}).get("coaching_center") or "",
                    "school": (r.get("lead") or {}).get("school") or "",
                    "grade": (r.get("lead") or {}).get("grade") or "",
                    "number_status": (r.get("lead") or {}).get("number_status") or "",
                    "call_status": r.get("call_status") or "Pending",
                    "attempts": r.get("attempts") or 0,
                    "assigned_to": r.get("assigned_to"),
                    "prior_dnc": r.get("lead_id") is not None and int(r["lead_id"]) in prior_dnc_ids,
                }
                for r in raw_pl
            ]
        else:
            leads_coro = sb.select_all(
                auth.token,
                "leads",
                {
                    "select": "id,campaign_id,coaching_center,school,grade,number_status,call_status,attempts,assigned_to",
                },
            )
            leads, (phases_raw, _), (campaigns, _), (profiles, _), (devices_raw, _) = await asyncio.gather(
                leads_coro, phases_coro, campaigns_coro, profiles_coro, devices_coro
            )
        device_by_user: dict[str, dict[str, Any]] = {}
        for d in devices_raw:
            enriched = _compute_device_online(d)
            uid = enriched.get("user_id")
            if uid and (uid not in device_by_user or enriched["is_online"]):
                device_by_user[uid] = enriched

        caller_stats: dict[str, dict[str, Any]] = {}
        for p in profiles:
            dev = device_by_user.get(p["id"])
            caller_stats[p["id"]] = {
                "id": p["id"],
                "full_name": p.get("full_name") or p.get("email") or "Caller",
                "email": p.get("email") or "",
                "role": p.get("role") or "caller",
                "is_active": bool(p.get("is_active", True)),
                "assigned_total": 0,
                "to_call": 0,
                "called": 0,
                "interested": 0,
                "completed": 0,
                "device_online": bool(dev and dev.get("is_online")),
                "device_name": dev.get("device_name") if dev else None,
            }

        camp_counts: dict[int, dict[str, int]] = {}
        unassigned_total = 0
        unassigned_valid = 0
        unassigned_to_call = 0
        assigned_total = 0
        total_to_call = 0
        schools_set: set[str] = set()
        grades_set: set[str] = set()
        coaching_set: set[str] = set()

        for r in leads:
            uid = r.get("assigned_to")
            ns = r.get("number_status") or ""
            st = r.get("call_status") or "Pending"
            is_valid = ns == "Valid"
            is_to_call = is_valid and st in TO_CALL_STATUSES and not bool(r.get("prior_dnc"))
            is_completed = st in COMPLETED_STATUSES

            if r.get("school"):
                schools_set.add(r["school"])
            if r.get("grade"):
                grades_set.add(r["grade"])
            if r.get("coaching_center"):
                coaching_set.add(r["coaching_center"])

            cid = r.get("campaign_id")
            if cid is not None:
                cc = camp_counts.setdefault(cid, {"total": 0, "unassigned": 0, "unassigned_to_call": 0})
                cc["total"] += 1
                if uid is None:
                    cc["unassigned"] += 1
                    if is_to_call:
                        cc["unassigned_to_call"] += 1

            if is_to_call:
                total_to_call += 1

            if uid is None:
                unassigned_total += 1
                if is_valid:
                    unassigned_valid += 1
                if is_to_call:
                    unassigned_to_call += 1
            else:
                assigned_total += 1
                st_entry = caller_stats.get(uid)
                if st_entry:
                    st_entry["assigned_total"] += 1
                    if is_to_call:
                        st_entry["to_call"] += 1
                    if int(r.get("attempts") or 0) > 0:
                        st_entry["called"] += 1
                    if st in ("Interested", "Admitted"):
                        st_entry["interested"] += 1
                    if is_completed:
                        st_entry["completed"] += 1

        enriched_campaigns = [
            {
                "id": c["id"],
                "name": c["name"],
                "source_file": c.get("source_file") or "",
                "total": camp_counts.get(c["id"], {}).get("total", 0),
                "unassigned": camp_counts.get(c["id"], {}).get("unassigned", 0),
                "unassigned_to_call": camp_counts.get(c["id"], {}).get("unassigned_to_call", 0),
            }
            for c in campaigns
            if camp_counts.get(c["id"], {}).get("total", 0) > 0
        ]

        res = {
            "phase_id": phase_id,
            "phases": phases_raw,
            "summary": {
                "total_leads": len(leads),
                "unassigned_total": unassigned_total,
                "unassigned_valid": unassigned_valid,
                "unassigned_to_call": unassigned_to_call,
                "assigned_total": assigned_total,
                "total_to_call": total_to_call,
            },
            "campaigns": enriched_campaigns,
            "filters": {
                "schools": sorted(schools_set),
                "grades": sorted(grades_set),
                "coaching_centers": sorted(coaching_set),
            },
            "callers": list(caller_stats.values()),
        }
        data_cache.set(ck, res, ttl_seconds=20.0)
        return res
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


def _build_phase_assignment_filter_params(body: AssignmentFilter) -> list[tuple[str, str]]:
    params: list[tuple[str, str]] = [
        ("select", "id,lead_id,lead:leads!inner(id)"),
        ("phase_id", f"eq.{body.phase_id}"),
    ]
    if body.scope == "unassigned":
        params.append(("assigned_to", "is.null"))
    elif body.scope == "caller" and body.source_caller_id:
        params.append(("assigned_to", f"eq.{body.source_caller_id}"))
    if body.campaign_id is not None:
        params.append(("lead.campaign_id", f"eq.{body.campaign_id}"))
    if body.school:
        params.append(("lead.school", f"eq.{body.school}"))
    if body.grade:
        params.append(("lead.grade", f"eq.{body.grade}"))
    if body.coaching_center:
        params.append(("lead.coaching_center", f"eq.{body.coaching_center}"))
    if body.valid_only:
        params.append(("lead.number_status", "eq.Valid"))
    if body.pending_only:
        params.append(("call_status", f"in.({','.join(TO_CALL_STATUSES)})"))
    return params


@app.post("/api/assignments/preview")
async def preview_assignment_pool(
    body: AssignmentFilter,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    try:
        if body.phase_id is not None:
            params = _build_phase_assignment_filter_params(body)
            if body.pending_only:
                rows = await sb.select_all(auth.token, "phase_leads", params)
                prior_dnc_ids = await _get_prior_dnc_lead_ids(auth.token, body.phase_id)
                if prior_dnc_ids:
                    rows = [r for r in rows if int(r["lead_id"]) not in prior_dnc_ids]
                return {"matching_count": len(rows)}
            params.extend([("limit", "1")])
            _, total = await sb.select(auth.token, "phase_leads", params, with_count=True)
            return {"matching_count": total or 0}
        params = _build_assignment_filter_params(body)
        params.extend([("limit", "1")])
        _, total = await sb.select(auth.token, "leads", params, with_count=True)
        return {"matching_count": total or 0}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/assignments/distribute")
async def distribute_assignments(
    body: SmartAssignRequest,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    try:
        if body.phase_id is not None:
            params = _build_phase_assignment_filter_params(body)
            params.append(("order", "id.asc"))
            rows = await sb.select_all(auth.token, "phase_leads", params)
            if body.pending_only:
                prior_dnc_ids = await _get_prior_dnc_lead_ids(auth.token, body.phase_id)
                if prior_dnc_ids:
                    rows = [r for r in rows if int(r["lead_id"]) not in prior_dnc_ids]
        else:
            params = _build_assignment_filter_params(body)
            params.append(("order", "id.asc"))
            rows = await sb.select_all(auth.token, "leads", params)
        matching_ids = [r["id"] for r in rows]
        matching_total = len(matching_ids)
        if not matching_ids:
            return {"assigned_total": 0, "matching_total": 0, "breakdown": []}

        profiles, _ = await sb.select(auth.token, "profiles", {"select": "id,full_name,email"})
        name_map = {p["id"]: (p.get("full_name") or p.get("email") or p["id"][:8]) for p in profiles}

        if body.max_count is not None and body.mode != "quotas":
            matching_ids = matching_ids[: body.max_count]

        buckets: dict[str | None, list[int]] = {}
        if body.mode == "even_split":
            targets = [u for u in body.caller_ids if u]
            if not targets:
                raise HTTPException(status_code=400, detail="Select at least one caller to split leads")
            for u in targets:
                buckets[u] = []
            for idx, lid in enumerate(matching_ids):
                buckets[targets[idx % len(targets)]].append(lid)
        elif body.mode == "quotas":
            valid_quotas = [q for q in body.quotas if q.user_id and q.count > 0]
            if not valid_quotas:
                raise HTTPException(status_code=400, detail="Enter a number > 0 for at least one caller")
            cursor = 0
            for q in valid_quotas:
                if cursor >= len(matching_ids):
                    break
                take = matching_ids[cursor : cursor + q.count]
                cursor += len(take)
                if take:
                    buckets.setdefault(q.user_id, []).extend(take)
        elif body.mode == "single":
            if not body.target_user_id:
                raise HTTPException(status_code=400, detail="Select a target caller")
            buckets[body.target_user_id] = matching_ids
        elif body.mode == "unassign":
            buckets[None] = matching_ids

        assigned_total = 0
        breakdown: list[dict[str, Any]] = []
        assign_fn = _chunked_assign_phase_leads if body.phase_id is not None else _chunked_assign_ids
        for uid, ids in buckets.items():
            if not ids:
                continue
            cnt = await assign_fn(auth.token, ids, uid)
            assigned_total += cnt
            breakdown.append(
                {
                    "user_id": uid,
                    "name": "Unassigned Pool" if uid is None else name_map.get(uid, uid[:8]),
                    "count": cnt,
                }
            )

        return {
            "assigned_total": assigned_total,
            "matching_total": matching_total,
            "breakdown": breakdown,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/assignments/reclaim")
async def reclaim_caller_leads(
    body: ReclaimLeadsRequest,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Admin access required")
    try:
        table = "phase_leads" if body.phase_id is not None else "leads"
        params: list[tuple[str, str]] = [
            ("select", "id"),
            ("assigned_to", f"eq.{body.from_user_id}"),
            ("order", "id.asc"),
        ]
        if body.phase_id is not None:
            params.append(("phase_id", f"eq.{body.phase_id}"))
        if body.only_pending:
            params.append(("call_status", f"in.({','.join(TO_CALL_STATUSES)})"))
        rows = await sb.select_all(auth.token, table, params)
        ids = [r["id"] for r in rows]
        if not ids:
            return {"moved": 0, "breakdown": []}

        profiles, _ = await sb.select(auth.token, "profiles", {"select": "id,full_name,email,role,is_active"})
        name_map = {p["id"]: (p.get("full_name") or p.get("email") or p["id"][:8]) for p in profiles}

        assign_fn = _chunked_assign_phase_leads if body.phase_id is not None else _chunked_assign_ids
        moved = 0
        breakdown: list[dict[str, Any]] = []
        if body.action == "unassign":
            moved = await assign_fn(auth.token, ids, None)
            breakdown.append({"user_id": None, "name": "Unassigned Pool", "count": moved})
        elif body.action == "transfer":
            if not body.to_user_id:
                raise HTTPException(status_code=400, detail="Select a caller to transfer leads to")
            moved = await assign_fn(auth.token, ids, body.to_user_id)
            breakdown.append({"user_id": body.to_user_id, "name": name_map.get(body.to_user_id, ""), "count": moved})
        elif body.action == "split_team":
            targets = [u for u in body.split_caller_ids if u and u != body.from_user_id]
            if not targets:
                targets = [
                    p["id"]
                    for p in profiles
                    if p["id"] != body.from_user_id and p.get("is_active", True) and p.get("role") == "caller"
                ]
            if not targets:
                targets = [p["id"] for p in profiles if p["id"] != body.from_user_id and p.get("is_active", True)]
            if not targets:
                raise HTTPException(status_code=400, detail="No other active callers available to split across")
            buckets: dict[str, list[int]] = {u: [] for u in targets}
            for idx, lid in enumerate(ids):
                buckets[targets[idx % len(targets)]].append(lid)
            for uid, chunk_ids in buckets.items():
                if chunk_ids:
                    cnt = await assign_fn(auth.token, chunk_ids, uid)
                    moved += cnt
                    breakdown.append({"user_id": uid, "name": name_map.get(uid, uid[:8]), "count": cnt})

        return {"moved": moved, "breakdown": breakdown}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


async def _import_parsed_leads(
    auth: AuthContext,
    parsed: list[dict[str, Any]],
    filename: str,
    sheets_processed: list[str],
    campaign_name: str | None = None,
    assign_to: str | None = None,
    assign_mode: str = "unassigned",
    phase_id: int | None = None,
    auto_create_phase: bool = True,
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

    rr_targets: list[str] = []
    if auth.is_admin and assign_mode == "even_split":
        profs, _ = await sb.select(auth.token, "profiles", {"select": "id,role,is_active", "order": "created_at.asc"})
        rr_targets = [p["id"] for p in profs if p.get("is_active", True) and p.get("role") == "caller"]
        if not rr_targets:
            rr_targets = [p["id"] for p in profs if p.get("is_active", True)]

    for idx, row in enumerate(parsed):
        row["campaign_id"] = campaign["id"]
        if not auth.is_admin:
            row["assigned_to"] = auth.user_id
        elif assign_mode == "even_split" and rr_targets:
            row["assigned_to"] = rr_targets[idx % len(rr_targets)]
        elif assign_mode == "single" or assign_to:
            row["assigned_to"] = assign_to
        else:
            row["assigned_to"] = None
        row["created_by"] = auth.user_id

    inserted = await sb.insert(auth.token, "leads", parsed, chunk_size=200)

    enrolled_phase = None
    target_phase_id = phase_id
    if auth.is_admin and target_phase_id is None and auto_create_phase:
        try:
            ph_rows = await sb.insert(
                auth.token,
                "call_phases",
                {
                    "name": f"Phase 1 — {campaign['name']}",
                    "phase_number": 1,
                    "description": f"Imported from {filename}",
                    "status": "active",
                    "color": "#4f46e5",
                    "created_by": auth.user_id,
                },
            )
            if ph_rows:
                enrolled_phase = ph_rows[0]
                target_phase_id = enrolled_phase["id"]
        except Exception:
            target_phase_id = None

    if target_phase_id is not None and inserted:
        try:
            pl_rows = [
                {
                    "phase_id": target_phase_id,
                    "lead_id": r["id"],
                    "assigned_to": r.get("assigned_to"),
                    "call_status": r.get("call_status") or "Pending",
                    "attempts": 0,
                    "comment": "",
                    "added_by": auth.user_id,
                }
                for r in inserted
            ]
            await sb.insert(auth.token, "phase_leads", pl_rows, chunk_size=200)
        except Exception:
            pass

    valid_count = sum(1 for r in inserted if r.get("number_status") == "Valid")
    manual_count = sum(1 for r in inserted if r.get("number_status") == "Manual Input Needed")
    missing_count = sum(1 for r in inserted if r.get("number_status") == "Missing")
    duplicate_count = sum(1 for r in inserted if r.get("duplicate_number"))
    return {
        "campaign": campaign,
        "phase": enrolled_phase,
        "phase_id": target_phase_id,
        "sheets_processed": sheets_processed,
        "sheet_count": len(sheets_processed),
        "imported": len(inserted),
        "valid": valid_count,
        "manual_input_needed": manual_count,
        "missing": missing_count,
        "duplicates": duplicate_count,
        "assign_mode": assign_mode if auth.is_admin else "self",
    }


@app.post("/api/leads/import-csv")
async def import_csv_upload(
    file: UploadFile = File(...),
    campaign_name: str = Query(default=""),
    assign_to: str | None = Query(default=None),
    assign_mode: str = Query(default="unassigned"),
    only_core_fields: bool = Query(default=True),
    phase_id: int | None = Query(default=None),
    auto_create_phase: bool = Query(default=True),
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    raw_bytes = await file.read()
    filename = file.filename or "upload.csv"
    try:
        existing_rows = await sb.select_all(
            auth.token,
            "leads",
            {"select": "number", "number": "neq."},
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
            assign_mode=assign_mode,
            phase_id=phase_id,
            auto_create_phase=auto_create_phase,
        )
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/leads/import-demo-csv")
async def import_demo_csv(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    if not settings.DEMO_CSV_PATH.exists():
        raise HTTPException(status_code=404, detail="Demo csv.csv not found in workspace")
    raw_bytes = settings.DEMO_CSV_PATH.read_bytes()
    try:
        existing_rows = await sb.select_all(
            auth.token,
            "leads",
            {"select": "number", "number": "neq."},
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
    phase_id: int | None = None,
    duplicates_only: bool = False,
    followups_only: bool = False,
    queue_filter: str = "",
    auth: AuthContext = Depends(get_auth),
) -> PlainTextResponse:
    effective_assigned = (
        auth.user_id if (not auth.is_admin and phase_id is not None) else (auth.user_id if assigned_to == "mine" else assigned_to)
    )
    try:
        if phase_id is not None:
            rows = await _query_phase_leads(
                auth.token,
                phase_id=phase_id,
                search=search,
                coaching_center=coaching_center,
                school=school,
                grade=grade,
                group_name=group_name,
                number_status=number_status,
                call_status=call_status,
                assigned_to=effective_assigned,
                campaign_id=campaign_id,
                duplicates_only=duplicates_only,
                followups_only=followups_only,
                queue_filter=queue_filter,
            )
        else:
            params = _build_lead_filter_params(
                search=search,
                coaching_center=coaching_center,
                school=school,
                grade=grade,
                group_name=group_name,
                number_status=number_status,
                call_status=call_status,
                assigned_to=effective_assigned,
                campaign_id=campaign_id,
                duplicates_only=duplicates_only,
                followups_only=followups_only,
                queue_filter=queue_filter,
            )
            params.append(("order", "id.asc"))
            rows = await sb.select_all(auth.token, "leads", params)
        csv_content = export_leads_to_csv(rows)
        return PlainTextResponse(
            content="\ufeff" + csv_content,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="autokal_leads_export.csv"'},
        )
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.get("/api/leads/export-xls")
async def export_xls(
    search: str = "",
    coaching_center: str = "",
    school: str = "",
    grade: str = "",
    group_name: str = "",
    number_status: str = "",
    call_status: str = "",
    assigned_to: str = "",
    campaign_id: int | None = None,
    phase_id: int | None = None,
    duplicates_only: bool = False,
    followups_only: bool = False,
    queue_filter: str = "",
    lead_ids: str = "",
    auth: AuthContext = Depends(get_auth),
) -> Response:
    effective_assigned = (
        auth.user_id if (not auth.is_admin and phase_id is not None) else (auth.user_id if assigned_to == "mine" else assigned_to)
    )
    try:
        if lead_ids.strip():
            parsed_ids = [tok.strip() for tok in lead_ids.split(",") if tok.strip().isdigit()]
            if not parsed_ids:
                raise HTTPException(status_code=400, detail="Invalid lead_ids parameter")
            rows = []
            for i in range(0, len(parsed_ids), 150):
                chunk = parsed_ids[i : i + 150]
                params: list[tuple[str, str]] = [
                    ("select", "*"),
                    ("id", f"in.({','.join(chunk)})"),
                    ("order", "id.asc"),
                    ("limit", "1000"),
                ]
                part, _ = await sb.select(auth.token, "leads", params)
                rows.extend(part)
        elif phase_id is not None:
            rows = await _query_phase_leads(
                auth.token,
                phase_id=phase_id,
                search=search,
                coaching_center=coaching_center,
                school=school,
                grade=grade,
                group_name=group_name,
                number_status=number_status,
                call_status=call_status,
                assigned_to=effective_assigned,
                campaign_id=campaign_id,
                duplicates_only=duplicates_only,
                followups_only=followups_only,
                queue_filter=queue_filter,
            )
        else:
            params = _build_lead_filter_params(
                search=search,
                coaching_center=coaching_center,
                school=school,
                grade=grade,
                group_name=group_name,
                number_status=number_status,
                call_status=call_status,
                assigned_to=effective_assigned,
                campaign_id=campaign_id,
                duplicates_only=duplicates_only,
                followups_only=followups_only,
                queue_filter=queue_filter,
            )
            params.append(("order", "id.asc"))
            rows = await sb.select_all(auth.token, "leads", params)
        xls_bytes = export_leads_to_xls(rows)
        return Response(
            content=xls_bytes,
            media_type="application/vnd.ms-excel",
            headers={"Content-Disposition": 'attachment; filename="autokal_leads_export.xls"'},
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
        resolved_phase_lead_id = body.phase_lead_id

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

                if body.phase_id is not None:
                    pl_rows, _ = await sb.select(
                        auth.token,
                        "phase_leads",
                        {
                            "phase_id": f"eq.{body.phase_id}",
                            "lead_id": f"eq.{body.lead_id}",
                            "select": "*",
                            "limit": "1",
                        },
                    )
                    if pl_rows:
                        pl = pl_rows[0]
                        resolved_phase_lead_id = pl["id"]
                        pl_upd = await sb.update(
                            auth.token,
                            "phase_leads",
                            {"id": f"eq.{pl['id']}"},
                            {
                                "call_status": "Calling",
                                "attempts": int(pl.get("attempts") or 0) + 1,
                                "last_called_at": now_iso,
                            },
                        )
                        pl_merged = pl_upd[0] if pl_upd else pl
                        pl_merged["lead"] = updated_lead
                        updated_lead = _merge_phase_lead_row(pl_merged)
                        await _attach_phase_history_to_leads(auth.token, [updated_lead], current_phase_id=body.phase_id)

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
        log_payload: dict[str, Any] = {
            "user_id": auth.user_id,
            "device_id": body.device_id,
            "lead_id": body.lead_id,
            "phone_number": dial_number,
            "lead_name": lead_name,
            "sim_slot": sim_slot,
            "state": "initiating",
        }
        if body.phase_id is not None:
            log_payload["phase_id"] = body.phase_id
        if resolved_phase_lead_id is not None:
            log_payload["phase_lead_id"] = resolved_phase_lead_id

        log_rows = await sb.insert(auth.token, "call_logs", log_payload)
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
    elif not auth.is_admin:
        params.append(("user_id", f"eq.{auth.user_id}"))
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

def _iso_to_local_date(iso_str: str | None, tz_offset_minutes: int = 0) -> str | None:
    """Convert an ISO-8601 timestamp string to a local YYYY-MM-DD date string.

    `tz_offset_minutes` follows JS `Date.prototype.getTimezoneOffset()` convention
    (UTC - Local in minutes, e.g., -360 for UTC+06:00).
    """
    if not iso_str:
        return None
    try:
        dt = datetime.fromisoformat(str(iso_str).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        local_dt = dt.astimezone(timezone.utc) - timedelta(minutes=tz_offset_minutes)
        return local_dt.date().isoformat()
    except Exception:
        return str(iso_str)[:10] if len(str(iso_str)) >= 10 else None


def _person_key_for_call(
    lead_id: Any,
    phone_number: Any,
    phone_to_lead: dict[str, int] | None = None,
) -> str | None:
    """Return a canonical per-person key so multiple dial attempts to the same person count once."""
    if lead_id is not None:
        try:
            return f"lead:{int(lead_id)}"
        except (TypeError, ValueError):
            pass
    digits = "".join(ch for ch in str(phone_number or "") if ch.isdigit())
    if not digits:
        return None
    canon = digits[-10:] if len(digits) >= 10 else digits
    if phone_to_lead and canon in phone_to_lead:
        return f"lead:{phone_to_lead[canon]}"
    return f"phone:{canon}"


def _build_daily_phase_progress(
    phases_list: list[dict[str, Any]],
    all_pl: list[dict[str, Any]],
    all_logs: list[dict[str, Any]],
    profile_map: dict[str, dict[str, Any]],
    tz_offset_minutes: int,
    today_local_str: str,
) -> list[dict[str, Any]]:
    """Build day-wise unique-person calling progress for each phase.

    Deduplicates multiple call attempts to the same person on the same day,
    and tracks new vs repeat persons across days so cumulative phase coverage
    never double-counts retried numbers.
    """
    enrolled_by_phase: dict[int, int] = {}
    pl_by_phase_lead: dict[int, dict[int, dict[str, Any]]] = {}
    phone_to_lead_by_phase: dict[int, dict[str, int]] = {}

    for pl in all_pl:
        pid_raw = pl.get("phase_id")
        if pid_raw is None:
            continue
        pid = int(pid_raw)
        enrolled_by_phase[pid] = enrolled_by_phase.get(pid, 0) + 1
        lid_raw = pl.get("lead_id")
        if lid_raw is not None:
            lid = int(lid_raw)
            pl_by_phase_lead.setdefault(pid, {})[lid] = pl
            lead_obj = pl.get("lead") or {}
            num_digits = "".join(ch for ch in str(lead_obj.get("number") or "") if ch.isdigit())
            if num_digits:
                canon = num_digits[-10:] if len(num_digits) >= 10 else num_digits
                phone_to_lead_by_phase.setdefault(pid, {})[canon] = lid

    logs_by_phase: dict[int, list[dict[str, Any]]] = {}
    for lg in all_logs:
        pid_raw = lg.get("phase_id")
        if pid_raw is None:
            continue
        logs_by_phase.setdefault(int(pid_raw), []).append(lg)

    def _caller_name(uid: str) -> str:
        prof = profile_map.get(uid) or {}
        return prof.get("full_name") or prof.get("email") or uid[:8]

    result: list[dict[str, Any]] = []
    for p in phases_list:
        pid = int(p["id"])
        enrolled = enrolled_by_phase.get(pid, 0)
        pl_map = pl_by_phase_lead.get(pid, {})
        phone_map = phone_to_lead_by_phase.get(pid, {})
        day_buckets: dict[str, dict[str, Any]] = {}

        def _ensure_day(day_str: str) -> dict[str, Any]:
            return day_buckets.setdefault(
                day_str,
                {
                    "persons": set(),
                    "connected": set(),
                    "interested": set(),
                    "completed": set(),
                    "raw_attempts": 0,
                    "talk_seconds": 0,
                    "callers": {},
                },
            )

        for lg in logs_by_phase.get(pid, []):
            day_str = _iso_to_local_date(lg.get("started_at"), tz_offset_minutes)
            if not day_str:
                continue
            pkey = _person_key_for_call(lg.get("lead_id"), lg.get("phone_number"), phone_map)
            if not pkey:
                continue
            box = _ensure_day(day_str)
            box["persons"].add(pkey)
            box["raw_attempts"] += 1
            dur = int(lg.get("duration_seconds") or 0)
            box["talk_seconds"] += dur
            if dur > 0:
                box["connected"].add(pkey)

            lead_status = ""
            if lg.get("lead_id") is not None:
                try:
                    lead_status = (pl_map.get(int(lg["lead_id"])) or {}).get("call_status") or ""
                except (TypeError, ValueError):
                    lead_status = ""
            disp = lg.get("disposition") or lead_status
            if disp in ("Interested", "Admitted"):
                box["interested"].add(pkey)
            if disp in COMPLETED_STATUSES or lead_status in COMPLETED_STATUSES:
                box["completed"].add(pkey)

            uid = lg.get("user_id")
            if uid:
                box["callers"].setdefault(str(uid), set()).add(pkey)

        # Fallback: include phase_leads with last_called_at not present in call_logs for that day
        for lid, pl in pl_map.items():
            last_called = pl.get("last_called_at")
            if not last_called:
                continue
            day_str = _iso_to_local_date(last_called, tz_offset_minutes)
            if not day_str:
                continue
            pkey = f"lead:{lid}"
            existing_box = day_buckets.get(day_str)
            if existing_box and pkey in existing_box["persons"]:
                continue
            box = _ensure_day(day_str)
            box["persons"].add(pkey)
            st = pl.get("call_status") or ""
            if st in ("Interested", "Admitted"):
                box["interested"].add(pkey)
            if st in COMPLETED_STATUSES:
                box["completed"].add(pkey)
            uid = pl.get("assigned_to")
            if uid:
                box["callers"].setdefault(str(uid), set()).add(pkey)

        seen_in_phase: set[str] = set()
        days_asc: list[dict[str, Any]] = []
        for day_str in sorted(day_buckets.keys()):
            box = day_buckets[day_str]
            persons: set[str] = box["persons"]
            new_persons = len(persons - seen_in_phase)
            repeat_persons = len(persons & seen_in_phase)
            seen_in_phase.update(persons)
            cumulative_unique = len(seen_in_phase)
            cumulative_pct = (
                min(100.0, round((cumulative_unique / enrolled) * 100, 1))
                if enrolled
                else 0.0
            )
            callers_list = sorted(
                [
                    {
                        "user_id": uid,
                        "name": _caller_name(uid),
                        "unique_persons": len(pset),
                    }
                    for uid, pset in box["callers"].items()
                ],
                key=lambda x: (-x["unique_persons"], x["name"]),
            )
            days_asc.append(
                {
                    "date": day_str,
                    "unique_persons": len(persons),
                    "new_persons": new_persons,
                    "repeat_persons": repeat_persons,
                    "connected_persons": len(box["connected"]),
                    "interested_persons": len(box["interested"]),
                    "completed_persons": len(box["completed"]),
                    "cumulative_unique": cumulative_unique,
                    "cumulative_pct": cumulative_pct,
                    "raw_attempts": box["raw_attempts"],
                    "talk_seconds": box["talk_seconds"],
                    "callers": callers_list,
                }
            )

        active_days = len(days_asc)
        total_unique = len(seen_in_phase)
        today_unique = len((day_buckets.get(today_local_str) or {}).get("persons", set()))
        avg_per_day = (
            round(sum(d["unique_persons"] for d in days_asc) / active_days, 1)
            if active_days
            else 0.0
        )
        coverage_pct = (
            min(100.0, round((total_unique / enrolled) * 100, 1))
            if enrolled
            else 0.0
        )
        total_attempts = sum(d["raw_attempts"] for d in days_asc)

        result.append(
            {
                "phase_id": pid,
                "phase_number": p.get("phase_number", 1),
                "name": p.get("name") or f"Phase {p.get('phase_number', 1)}",
                "status": p.get("status") or "active",
                "color": p.get("color") or "#4f46e5",
                "enrolled": enrolled,
                "total_unique_persons": total_unique,
                "today_unique_persons": today_unique,
                "active_days": active_days,
                "avg_per_day": avg_per_day,
                "coverage_pct": coverage_pct,
                "total_attempts": total_attempts,
                "days": list(reversed(days_asc)),
            }
        )

    return result


@app.get("/api/analytics/summary")
async def analytics_summary(
    phase_id: int | None = None,
    tz_offset: int = Query(default=0, ge=-840, le=840),
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    ck = f"analytics:{auth.user_id}:{auth.role}:{phase_id}:{tz_offset}"
    cached = data_cache.get(ck)
    if cached is not None:
        return cached
    try:
        log_params: dict[str, str] = {
            "select": "id,user_id,lead_id,phone_number,state,started_at,duration_seconds,disposition,phase_id,phase_lead_id",
            "order": "started_at.desc,id.desc",
        }
        if not auth.is_admin:
            log_params["user_id"] = f"eq.{auth.user_id}"

        all_pl_params: dict[str, str] = {
            "select": "phase_id,lead_id,assigned_to,call_status,attempts,last_called_at,lead:leads(number)",
        }
        if not auth.is_admin:
            all_pl_params["assigned_to"] = f"eq.{auth.user_id}"

        logs_coro = sb.select_all(auth.token, "call_logs", log_params)
        phases_coro = sb.select(
            auth.token,
            "call_phases",
            {"select": "id,name,phase_number,status,color", "status": "neq.archived", "order": "phase_number.asc,created_at.desc"},
        )
        all_pl_coro = sb.select_all(auth.token, "phase_leads", all_pl_params)
        profiles_coro = sb.select(auth.token, "profiles", {"select": "id,full_name,email,role"})

        if phase_id is not None:
            an_pl_params: dict[str, str] = {
                "phase_id": f"eq.{phase_id}",
                "select": "id,lead_id,assigned_to,call_status,attempts,next_followup_at,last_called_at,lead:leads!inner(coaching_center,school,grade,group_name,number,number_status,duplicate_number)",
            }
            if not auth.is_admin:
                an_pl_params["assigned_to"] = f"eq.{auth.user_id}"
            raw_pl, all_logs, (phases_list, _), all_pl, (profiles, _) = await asyncio.gather(
                sb.select_all(auth.token, "phase_leads", an_pl_params),
                logs_coro,
                phases_coro,
                all_pl_coro,
                profiles_coro,
            )
            leads = [
                {
                    "id": r["lead_id"],
                    "coaching_center": (r.get("lead") or {}).get("coaching_center") or "",
                    "school": (r.get("lead") or {}).get("school") or "",
                    "grade": (r.get("lead") or {}).get("grade") or "",
                    "group_name": (r.get("lead") or {}).get("group_name") or "",
                    "number": (r.get("lead") or {}).get("number") or "",
                    "number_status": (r.get("lead") or {}).get("number_status") or "",
                    "duplicate_number": bool((r.get("lead") or {}).get("duplicate_number")),
                    "call_status": r.get("call_status") or "Pending",
                    "attempts": int(r.get("attempts") or 0),
                    "assigned_to": r.get("assigned_to"),
                    "next_followup_at": r.get("next_followup_at"),
                    "last_called_at": r.get("last_called_at"),
                }
                for r in raw_pl
            ]
        else:
            leads, all_logs, (phases_list, _), all_pl, (profiles, _) = await asyncio.gather(
                sb.select_all(
                    auth.token,
                    "leads",
                    {
                        "select": "id,coaching_center,school,grade,group_name,number,number_status,duplicate_number,call_status,attempts,assigned_to,next_followup_at,last_called_at",
                    },
                ),
                logs_coro,
                phases_coro,
                all_pl_coro,
                profiles_coro,
            )

        logs = (
            [l for l in all_logs if l.get("phase_id") is not None and int(l["phase_id"]) == int(phase_id)]
            if phase_id is not None
            else all_logs
        )

        # Phase-level comparison across all non-archived phases
        pl_by_phase: dict[int, dict[str, int]] = {}
        for pl in all_pl:
            pid = pl.get("phase_id")
            if pid is None:
                continue
            box = pl_by_phase.setdefault(int(pid), {"total": 0, "called": 0, "interested": 0, "admitted": 0, "completed": 0})
            st = pl.get("call_status") or "Pending"
            box["total"] += 1
            if int(pl.get("attempts") or 0) > 0 or st != "Pending":
                box["called"] += 1
            if st in ("Interested", "Admitted"):
                box["interested"] += 1
            if st == "Admitted":
                box["admitted"] += 1
            if st in COMPLETED_STATUSES:
                box["completed"] += 1

        by_phase = [
            {
                "id": p["id"],
                "name": p["name"],
                "phase_number": p["phase_number"],
                "status": p["status"],
                "color": p.get("color") or "#4f46e5",
                **pl_by_phase.get(int(p["id"]), {"total": 0, "called": 0, "interested": 0, "admitted": 0, "completed": 0}),
            }
            for p in phases_list
        ]

        profile_map = {p["id"]: p for p in profiles}

        now = datetime.now(timezone.utc)
        today_local_str = (now - timedelta(minutes=tz_offset)).date().isoformat()

        daily_progress_by_phase = _build_daily_phase_progress(
            phases_list=phases_list,
            all_pl=all_pl,
            all_logs=all_logs,
            profile_map=profile_map,
            tz_offset_minutes=tz_offset,
            today_local_str=today_local_str,
        )

        total_leads = len(leads)
        valid_numbers = sum(1 for r in leads if r.get("number_status") == "Valid")
        manual_needed = sum(1 for r in leads if r.get("number_status") == "Manual Input Needed")
        missing_numbers = sum(1 for r in leads if r.get("number_status") == "Missing")
        duplicates = sum(1 for r in leads if r.get("duplicate_number"))
        interested = sum(1 for r in leads if r.get("call_status") in ("Interested", "Admitted"))
        admitted = sum(1 for r in leads if r.get("call_status") == "Admitted")
        pending = sum(1 for r in leads if r.get("call_status") == "Pending")

        due_followups = 0
        scoped_phone_to_lead: dict[str, int] = {}
        for r in leads:
            nf = r.get("next_followup_at")
            if nf:
                try:
                    if datetime.fromisoformat(nf.replace("Z", "+00:00")) <= now:
                        due_followups += 1
                except Exception:
                    pass
            num_digits = "".join(ch for ch in str(r.get("number") or "") if ch.isdigit())
            if num_digits and r.get("id") is not None:
                canon = num_digits[-10:] if len(num_digits) >= 10 else num_digits
                scoped_phone_to_lead[canon] = int(r["id"])

        calls_today = 0
        persons_today_set: set[str] = set()
        total_unique_persons_set: set[str] = set()
        for l in logs:
            d_str = _iso_to_local_date(l.get("started_at"), tz_offset)
            pkey = _person_key_for_call(l.get("lead_id"), l.get("phone_number"), scoped_phone_to_lead)
            if pkey:
                total_unique_persons_set.add(pkey)
            if d_str == today_local_str:
                calls_today += 1
                if pkey:
                    persons_today_set.add(pkey)
        for r in leads:
            lc = r.get("last_called_at")
            if lc and r.get("id") is not None:
                pkey = f"lead:{int(r['id'])}"
                total_unique_persons_set.add(pkey)
                if _iso_to_local_date(lc, tz_offset) == today_local_str:
                    persons_today_set.add(pkey)

        persons_called_today = len(persons_today_set)
        total_unique_persons_called = len(total_unique_persons_set)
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

        res = {
            "phase_id": phase_id,
            "today_date": today_local_str,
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
                "persons_called_today": persons_called_today,
                "total_unique_persons_called": total_unique_persons_called,
                "calls_today": calls_today,
                "connected_calls": connected_calls,
                "total_calls": len(logs),
                "total_talk_seconds": total_talk_seconds,
            },
            "by_phase": by_phase,
            "daily_progress_by_phase": daily_progress_by_phase,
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
        data_cache.set(ck, res, ttl_seconds=15.0)
        return res
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


# ── Call Script Notes (Admin Push -> Live Team Popup) ────────────────────────

@app.get("/api/scripts")
async def list_script_notes(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
    ck = f"scripts:{auth.role}"
    cached = data_cache.get(ck)
    if cached is not None:
        return cached
    try:
        rows, _ = await sb.select(
            auth.token,
            "script_notes",
            {"select": "*", "order": "is_pinned.desc,updated_at.desc", "limit": "50"},
        )
        res = {"scripts": rows, "is_admin": auth.is_admin}
        data_cache.set(ck, res, ttl_seconds=20.0)
        return res
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.get("/api/bootstrap")
async def bootstrap_workspace(
    phase_id: int | None = None,
    queue_filter: str = "to_call",
    limit: int = Query(default=100, ge=1, le=500),
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    """Single-roundtrip initial load: returns profile, team, filters, phases, scripts, devices, counts & first page of leads in parallel."""
    try:
        team_res, filters_res, phases_res, scripts_res, devices_res = await asyncio.gather(
            list_team(auth=auth),
            get_lead_filters(auth=auth),
            list_phases(include_archived=False, auth=auth),
            list_script_notes(auth=auth),
            list_devices(mine_only=True, auth=auth),
        )

        # Auto-pick active phase for callers if phase_id is unset or has no leads assigned to them
        phases_list = phases_res.get("phases") or []
        effective_phase_id = phase_id
        if effective_phase_id is not None and not any(int(p["id"]) == int(effective_phase_id) for p in phases_list):
            effective_phase_id = None
        if not auth.is_admin:
            my_phases = [p for p in phases_list if p.get("status") != "archived" and (p.get("total") or 0) > 0]
            if effective_phase_id is not None and not any(int(p["id"]) == int(effective_phase_id) for p in my_phases):
                effective_phase_id = None
            if effective_phase_id is None and my_phases:
                pref = next((p for p in my_phases if p.get("status") == "active" and (p.get("to_call") or 0) > 0), None) \
                    or next((p for p in my_phases if p.get("status") == "active"), None) \
                    or my_phases[0]
                effective_phase_id = int(pref["id"])

        counts_res, leads_res = await asyncio.gather(
            get_queue_counts(assigned_to="", phase_id=effective_phase_id, auth=auth),
            list_leads(
                phase_id=effective_phase_id,
                queue_filter=queue_filter,
                limit=limit,
                offset=0,
                auth=auth,
            ),
        )

        return {
            "me": {
                "user_id": auth.user_id,
                "email": auth.email,
                "profile": auth.profile,
                "supabase_url": settings.SUPABASE_URL,
            },
            "health": {
                "status": "ok",
                "demo_csv_available": settings.DEMO_CSV_PATH.exists(),
                "apk_version": APK_VERSION,
            },
            "active_phase_id": effective_phase_id,
            "team": team_res.get("members") or [],
            "filters": filters_res,
            "phases": phases_list,
            "scripts": scripts_res.get("scripts") or [],
            "devices": devices_res.get("devices") or [],
            "queue_counts": counts_res,
            "leads_page": leads_res,
        }
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.post("/api/scripts")
async def push_script_note(
    body: ScriptNoteUpsert,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Only admins can push script notes")
    payload = {
        "title": body.title.strip() or "Call Script",
        "content": body.content.strip(),
        "phase_id": body.phase_id,
        "is_pinned": body.is_pinned,
        "updated_by": auth.user_id,
    }
    try:
        if body.id is not None:
            rows = await sb.update(auth.token, "script_notes", {"id": f"eq.{body.id}"}, payload)
            if not rows:
                raise HTTPException(status_code=404, detail="Script note not found")
            saved = rows[0]
        else:
            # Upsert by scope: update existing pinned script for the same phase_id (or global NULL) if present
            lookup_params: dict[str, str] = {"select": "id", "order": "updated_at.desc", "limit": "1"}
            if body.phase_id is None:
                lookup_params["phase_id"] = "is.null"
            else:
                lookup_params["phase_id"] = f"eq.{body.phase_id}"
            existing, _ = await sb.select(auth.token, "script_notes", lookup_params)
            if existing:
                rows = await sb.update(auth.token, "script_notes", {"id": f"eq.{existing[0]['id']}"}, payload)
                saved = rows[0] if rows else payload
            else:
                rows = await sb.insert(auth.token, "script_notes", payload)
                saved = rows[0]

        # If tied to a specific phase, keep call_phases.script_note in sync too
        if body.phase_id is not None:
            try:
                await sb.update(
                    auth.token,
                    "call_phases",
                    {"id": f"eq.{body.phase_id}"},
                    {"script_note": payload["content"]},
                )
            except Exception:
                pass

        return {"script": saved}
    except SupabaseAPIError as exc:
        raise _handle_sb_error(exc)


@app.delete("/api/scripts/{script_id}")
async def delete_script_note(
    script_id: int,
    auth: AuthContext = Depends(get_auth),
) -> dict[str, Any]:
    if not auth.is_admin:
        raise HTTPException(status_code=403, detail="Only admins can delete script notes")
    try:
        deleted = await sb.delete(auth.token, "script_notes", {"id": f"eq.{script_id}"})
        return {"deleted": len(deleted)}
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

    latest_script = None
    try:
        srows, _ = await sb.select(
            token,
            "script_notes",
            {"select": "id,title,phase_id,updated_at", "order": "updated_at.desc", "limit": "1"},
        )
        latest_script = srows[0] if srows else None
    except Exception:
        latest_script = None

    return {
        "type": "sync",
        "devices": devices,
        "latest_call": latest_log,
        "incoming_lead": incoming_lead,
        "recent_commands": cmds,
        "latest_script": latest_script,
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
                latest_script = payload.get("latest_script")
                fp = str(
                    (
                        [(d["id"], d["effective_status"], d.get("battery_level"), d.get("selected_sim_slot"), d.get("is_default_dialer"), d.get("sim_slots")) for d in devices],
                        (latest_log["id"], latest_log["state"], latest_log["duration_seconds"], latest_log.get("ended_at")) if latest_log else None,
                        [(c["id"], c["status"], c.get("error_message")) for c in cmds],
                        (latest_script["id"], latest_script.get("updated_at")) if latest_script else None,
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


@app.get("/sw.js")
async def serve_service_worker():
    sw_path = STATIC_DIR / "sw.js"
    if not sw_path.exists():
        raise HTTPException(status_code=404, detail="Service worker not found")
    return FileResponse(
        str(sw_path),
        media_type="application/javascript",
        headers={
            "Cache-Control": "no-cache",
            "Service-Worker-Allowed": "/",
        },
    )


@app.get("/")
@app.get("/dialer")
@app.get("/phases")
@app.get("/assign")
@app.get("/followups")
@app.get("/analytics")
@app.get("/team")
async def serve_index():
    index_path = STATIC_DIR / "index.html"
    if not index_path.exists():
        return {"message": "AutoKal Backend API is running. UI not built yet."}
    return FileResponse(
        str(index_path),
        headers={"Cache-Control": "no-cache"},
    )
