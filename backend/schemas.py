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
    assigned_to: str | None = None  # single caller UUID, or None to unassign
    round_robin_user_ids: list[str] | None = None  # optional even split across callers


class DeviceSimUpdate(BaseModel):
    selected_sim_slot: int = Field(ge=0, le=3)


class DialRequest(BaseModel):
    device_id: str
    lead_id: int | None = None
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
