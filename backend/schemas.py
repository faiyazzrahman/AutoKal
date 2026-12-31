"""Pydantic v2 request and response schemas for AutoKal API."""
from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, Field


class SignupRequest(BaseModel):
    email: str
    password: str = Field(min_length=6)
    full_name: str = Field(min_length=1, max_length=120)


class LoginRequest(BaseModel):
    email: str
    password: str


class RefreshRequest(BaseModel):
    refresh_token: str


class TeamMemberUpdate(BaseModel):
    role: Literal["admin", "caller"] | None = None
    is_active: bool | None = None
    full_name: str | None = None


class TeamMemberCreate(BaseModel):
    full_name: str = Field(min_length=1, max_length=120)
    email: str
    password: str = Field(min_length=6)
    role: Literal["admin", "caller"] = "caller"


class LeadCreate(BaseModel):
    campaign_id: int | None = None
    coaching_center: str = ""
    school: str = ""
    grade: str = ""
    group_name: str = ""
    source_file: str = "Manual Entry"
    source_row: int | None = None
    sl: int | None = None
    name: str = ""
    number_raw: str = ""
    number: str = ""
    comment: str = ""
    contact_type: str = ""
    call_status: str = "Pending"
    assigned_to: str | None = None
    next_followup_at: str | None = None


class LeadUpdate(BaseModel):
    phase_id: int | None = None
    coaching_center: str | None = None
    school: str | None = None
    grade: str | None = None
    group_name: str | None = None
    sl: int | None = None
    name: str | None = None
    number_raw: str | None = None
    number: str | None = None
    comment: str | None = None
    contact_type: str | None = None
    call_status: str | None = None
    attempts: int | None = None
    assigned_to: str | None = None
    next_followup_at: str | None = None


class BulkDeleteRequest(BaseModel):
    lead_ids: list[int] = Field(min_length=1)


class BulkAssignRequest(BaseModel):
    lead_ids: list[int] = Field(min_length=1)
    phase_id: int | None = None
    assigned_to: str | None = None  # single caller UUID, or None to unassign
    round_robin_user_ids: list[str] | None = None  # optional even split across callers


class AssignmentFilter(BaseModel):
    phase_id: int | None = None
    scope: Literal["unassigned", "all", "caller"] = "unassigned"
    source_caller_id: str | None = None
    campaign_id: int | None = None
    school: str = ""
    grade: str = ""
    coaching_center: str = ""
    valid_only: bool = True
    pending_only: bool = True


class CallerQuotaItem(BaseModel):
    user_id: str
    count: int = Field(ge=0, le=50000)


class SmartAssignRequest(AssignmentFilter):
    mode: Literal["even_split", "quotas", "single", "unassign"] = "even_split"
    caller_ids: list[str] = Field(default_factory=list)
    quotas: list[CallerQuotaItem] = Field(default_factory=list)
    target_user_id: str | None = None
    max_count: int | None = Field(default=None, ge=1, le=50000)


class ReclaimLeadsRequest(BaseModel):
    phase_id: int | None = None
    from_user_id: str
    only_pending: bool = True
    action: Literal["unassign", "transfer", "split_team"] = "unassign"
    to_user_id: str | None = None
    split_caller_ids: list[str] = Field(default_factory=list)


class PhaseCreate(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    phase_number: int = Field(default=1, ge=1, le=99)
    description: str = ""
    script_note: str = ""
    status: Literal["active", "paused", "completed", "archived"] = "active"
    color: str = "#4f46e5"


class PhaseUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=160)
    phase_number: int | None = Field(default=None, ge=1, le=99)
    description: str | None = None
    script_note: str | None = None
    status: Literal["active", "paused", "completed", "archived"] | None = None
    color: str | None = None


class PhaseEnrollFilter(BaseModel):
    source_phase_id: int | None = None
    campaign_id: int | None = None
    school: str = ""
    grade: str = ""
    coaching_center: str = ""
    call_statuses: list[str] = Field(default_factory=list)
    valid_only: bool = True
    exclude_dnc: bool = True
    exclude_phase_id: int | None = None
    lead_ids: list[int] = Field(default_factory=list)


class PhaseEnrollRequest(PhaseEnrollFilter):
    assign_mode: Literal["unassigned", "keep", "even_split", "single"] = "unassigned"
    target_user_id: str | None = None
    caller_ids: list[str] = Field(default_factory=list)


class DeviceSimUpdate(BaseModel):
    selected_sim_slot: int = Field(ge=0, le=3)


class DialRequest(BaseModel):
    device_id: str
    lead_id: int | None = None
    phase_id: int | None = None
    phase_lead_id: int | None = None
    phone_number: str
    lead_name: str = ""
    lead_meta: str = ""
    sim_slot: int | None = None


class CallControlRequest(BaseModel):
    device_id: str
    command: Literal["END_CALL", "ANSWER_CALL", "REJECT_CALL", "TOGGLE_SPEAKER", "TOGGLE_MUTE", "PING"]
    lead_id: int | None = None
    payload: dict[str, Any] = Field(default_factory=dict)


class CallLogWrapupUpdate(BaseModel):
    disposition: str = ""
    notes: str = ""


class ScriptNoteUpsert(BaseModel):
    id: int | None = None
    title: str = Field(default="Call Script", min_length=1, max_length=160)
    content: str = ""
    phase_id: int | None = None
    is_pinned: bool = True
