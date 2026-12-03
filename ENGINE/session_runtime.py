"""
Long-lived dual-agent session runtime, SQLite persistence, N-turn compaction,
and Cold-Start Working Set rehydration (Issues #71 & #73).
"""

from __future__ import annotations

import glob
import json
import os
import sqlite3
import tempfile
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Dict, Iterator, List, Optional, Tuple

from ENGINE.session_adapters import get_adapter, SessionAdapter

VALID_ROLES = ("active_gm", "shadow_narrator")
DEFAULT_COMPACTION_INTERVAL_TURNS = 15
DEFAULT_WORLD_BIBLE_CHAR_BUDGET = 6000


def validate_campaign_id(campaign_id: Optional[str]) -> str:
    """Validate that campaign_id is a safe single path segment without traversal characters."""
    if not isinstance(campaign_id, str) or not campaign_id.strip():
        raise ValueError("Invalid campaign id: must be a non-empty string.")
    cid = campaign_id.strip()
    if "\x00" in cid or "/" in cid or "\\" in cid or ".." in cid:
        raise ValueError(f"Invalid campaign id '{campaign_id}': path separators and '..' are not allowed.")
    return cid


def resolve_allowed_roots(root_dir: str) -> List[str]:
    """Return canonical allowed root directories for campaign/workspace access."""
    abs_root = os.path.abspath(root_dir)
    roots = [
        abs_root,
        os.path.abspath(os.path.join(abs_root, "..", "whimsy-campaigns")),
        os.path.abspath(tempfile.gettempdir()),
    ]
    return roots


def is_path_within(target_path: str, allowed_roots: List[str]) -> bool:
    """Return True if target_path resolves inside one of allowed_roots via os.path.commonpath."""
    abs_target = os.path.realpath(os.path.abspath(target_path))
    for root in allowed_roots:
        abs_root = os.path.realpath(os.path.abspath(root))
        try:
            if os.path.commonpath([abs_root, abs_target]) == abs_root:
                return True
        except ValueError:
            continue
    return False


def validate_and_resolve_paths(
    base_root_dir: str,
    campaign: Optional[str] = None,
    campaign_dir: Optional[str] = None,
    requested_root_dir: Optional[str] = None,
) -> Tuple[str, Optional[str], Optional[str]]:
    """
    Validate campaign, campaign_dir, and optional root_dir against allowed roots.
    Returns (workspace_root, validated_campaign, resolved_campaign_dir).
    Raises ValueError for invalid campaign IDs and PermissionError for path escapes.
    """
    allowed_roots = resolve_allowed_roots(base_root_dir)

    workspace_root = os.path.abspath(base_root_dir)
    if requested_root_dir:
        if not is_path_within(requested_root_dir, allowed_roots):
            raise PermissionError("Access denied: root_dir escapes allowed workspace roots.")
        workspace_root = os.path.abspath(requested_root_dir)

    validated_campaign = validate_campaign_id(campaign) if campaign else None

    resolved_cdir: Optional[str] = None
    if campaign_dir:
        if not is_path_within(campaign_dir, allowed_roots):
            raise PermissionError("Access denied: campaign_dir escapes allowed workspace roots.")
        resolved_cdir = os.path.abspath(campaign_dir)
    elif validated_campaign:
        cand = os.path.join(workspace_root, "CAMPAIGNS", validated_campaign)
        if os.path.isdir(cand):
            resolved_cdir = os.path.abspath(cand)
        else:
            sibling_cand = os.path.join(os.path.dirname(os.path.abspath(base_root_dir)), "whimsy-campaigns", validated_campaign)
            if os.path.isdir(sibling_cand):
                resolved_cdir = os.path.abspath(sibling_cand)

    return workspace_root, validated_campaign, resolved_cdir


def normalize_role(role: Optional[str]) -> str:
    if not role:
        return "active_gm"
    r = role.strip().lower()
    if r in ("active", "active_gm", "gm", "narrator"):
        return "active_gm"
    if r in ("shadow", "shadow_narrator", "shadow_gm"):
        return "shadow_narrator"
    raise ValueError(f"Invalid session role '{role}'. Must be one of {VALID_ROLES}.")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _strip_yaml_inline_comment(val: str) -> str:
    """Strip unquoted `# ...` inline comments from a YAML scalar value."""
    in_single = False
    in_double = False
    for idx, ch in enumerate(val):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or val[idx - 1].isspace():
                return val[:idx].strip()
    return val.strip()


def _parse_simple_yaml(text: str) -> Dict[str, Any]:
    """Minimal key:value YAML parser for CONFIG.yaml without external dependencies."""
    data: Dict[str, Any] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or ":" not in line:
            continue
        key, val = line.split(":", 1)
        key = key.strip()
        val = _strip_yaml_inline_comment(val).strip('"').strip("'")
        if val.lower() in ("true", "false"):
            data[key] = val.lower() == "true"
        else:
            try:
                data[key] = int(val)
            except ValueError:
                try:
                    data[key] = float(val)
                except ValueError:
                    data[key] = val
    return data


def load_campaign_session_settings(campaign_path: Optional[str]) -> Dict[str, Any]:
    """Read session-related settings from CONFIG.yaml and campaign_config.json."""
    settings: Dict[str, Any] = {}
    if not campaign_path or not os.path.isdir(campaign_path):
        return settings

    cfg_json_path = os.path.join(campaign_path, "campaign_config.json")
    if os.path.isfile(cfg_json_path):
        try:
            with open(cfg_json_path, "r", encoding="utf-8") as f:
                cfg_json = json.load(f)
            if isinstance(cfg_json, dict):
                if "compaction_interval_turns" in cfg_json:
                    settings["compaction_interval_turns"] = cfg_json["compaction_interval_turns"]
                if isinstance(cfg_json.get("session"), dict):
                    sess_cfg = cfg_json["session"]
                    if "compaction_interval_turns" in sess_cfg:
                        settings["compaction_interval_turns"] = sess_cfg["compaction_interval_turns"]
                    if "provider" in sess_cfg:
                        settings["session_provider"] = sess_cfg["provider"]
                if "session_provider" in cfg_json:
                    settings["session_provider"] = cfg_json["session_provider"]
        except Exception:
            pass

    cfg_yaml_path = os.path.join(campaign_path, "CONFIG.yaml")
    if os.path.isfile(cfg_yaml_path):
        try:
            with open(cfg_yaml_path, "r", encoding="utf-8") as f:
                yaml_data = _parse_simple_yaml(f.read())
            if "compaction_interval_turns" in yaml_data:
                settings["compaction_interval_turns"] = yaml_data["compaction_interval_turns"]
            elif "context_turn_budget" in yaml_data and "compaction_interval_turns" not in settings:
                settings["compaction_interval_turns"] = yaml_data["context_turn_budget"]
            if "session_provider" in yaml_data:
                settings["session_provider"] = yaml_data["session_provider"]
        except Exception:
            pass

    return settings


def resolve_compaction_interval(
    campaign_path: Optional[str],
    request_override: Optional[int] = None,
    db_value: Optional[int] = None,
) -> int:
    """
    Resolve compaction_interval_turns with priority:
    request_override > CONFIG.yaml / campaign_config.json > DB > default (15).
    Raises ValueError if an explicit request_override is <= 0 or non-numeric.
    """
    if request_override is not None:
        try:
            val = int(request_override)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"compaction_interval_turns must be a positive integer, got {request_override!r}.") from exc
        if val <= 0:
            raise ValueError(f"compaction_interval_turns must be > 0, got {val}.")
        return val

    cfg = load_campaign_session_settings(campaign_path)
    if cfg.get("compaction_interval_turns") is not None:
        try:
            val = int(cfg["compaction_interval_turns"])
            if val > 0:
                return val
        except (TypeError, ValueError):
            pass

    if db_value is not None:
        try:
            val = int(db_value)
            if val > 0:
                return val
        except (TypeError, ValueError):
            pass

    return DEFAULT_COMPACTION_INTERVAL_TURNS


def build_cold_start_working_set(
    campaign_path: Optional[str],
    role: str = "active_gm",
    world_bible_char_budget: int = DEFAULT_WORLD_BIBLE_CHAR_BUDGET,
) -> str:
    """
    Assemble the Cold-Start Working Set for session rehydration after compaction:
    - AGENTS.md
    - GAMEPLAY/status.json
    - IDEAS/agent_channel.md
    - TURNS/ACTIVE/*.md
    - WORLD_BIBLE/CORE/*.md and active scene/location files (bounded by world_bible_char_budget)
    """
    sections: List[str] = [
        f"[COLD-START REHYDRATION | ROLE: {role}]",
        "Resume campaign continuity from the authoritative Cold-Start Working Set below.",
    ]

    if not campaign_path or not os.path.isdir(campaign_path):
        return "\n\n".join(sections)

    agents_path = os.path.join(campaign_path, "AGENTS.md")
    if os.path.isfile(agents_path):
        with open(agents_path, "r", encoding="utf-8") as f:
            sections.append(f"=== AGENTS.md ===\n{f.read().strip()}")

    status_data: Dict[str, Any] = {}
    status_path = os.path.join(campaign_path, "GAMEPLAY", "status.json")
    if os.path.isfile(status_path):
        with open(status_path, "r", encoding="utf-8") as f:
            raw_status = f.read().strip()
        sections.append(f"=== GAMEPLAY/status.json ===\n{raw_status}")
        try:
            status_data = json.loads(raw_status)
        except Exception:
            status_data = {}

    channel_path = os.path.join(campaign_path, "IDEAS", "agent_channel.md")
    if os.path.isfile(channel_path):
        with open(channel_path, "r", encoding="utf-8") as f:
            sections.append(f"=== IDEAS/agent_channel.md ===\n{f.read().strip()}")

    active_turns_dir = os.path.join(campaign_path, "TURNS", "ACTIVE")
    if os.path.isdir(active_turns_dir):
        turn_files = sorted(glob.glob(os.path.join(active_turns_dir, "*.md")))
        turn_blocks = []
        for tf in turn_files:
            with open(tf, "r", encoding="utf-8") as f:
                turn_blocks.append(f"--- {os.path.basename(tf)} ---\n{f.read().strip()}")
        if turn_blocks:
            sections.append("=== TURNS/ACTIVE ===\n" + "\n\n".join(turn_blocks))

    wb_dir = os.path.join(campaign_path, "WORLD_BIBLE")
    if os.path.isdir(wb_dir) and world_bible_char_budget > 0:
        wb_files: List[str] = []
        core_dir = os.path.join(wb_dir, "CORE")
        if os.path.isdir(core_dir):
            wb_files.extend(sorted(glob.glob(os.path.join(core_dir, "*.md"))))

        # Prioritize active location/scene files if mentioned in status.json
        active_loc = ""
        if isinstance(status_data.get("scene_anchor"), dict):
            active_loc = str(status_data["scene_anchor"].get("location", "")).lower()

        loc_dir = os.path.join(wb_dir, "LOCATIONS")
        if os.path.isdir(loc_dir):
            loc_files = sorted(glob.glob(os.path.join(loc_dir, "*.md")))
            matching = [lf for lf in loc_files if active_loc and os.path.splitext(os.path.basename(lf))[0].lower() in active_loc]
            others = [lf for lf in loc_files if lf not in matching]
            wb_files.extend(matching + others)

        # Include any remaining top-level or nested .md files not yet added
        seen = {os.path.abspath(p) for p in wb_files}
        for root, _, files in os.walk(wb_dir):
            for fname in sorted(files):
                if fname.endswith(".md"):
                    fpath = os.path.abspath(os.path.join(root, fname))
                    if fpath not in seen:
                        seen.add(fpath)
                        wb_files.append(fpath)

        wb_blocks: List[str] = []
        used_chars = 0
        for wf in wb_files:
            if used_chars >= world_bible_char_budget:
                break
            rel = os.path.relpath(wf, campaign_path).replace("\\", "/")
            with open(wf, "r", encoding="utf-8") as f:
                content = f.read().strip()
            block = f"--- {rel} ---\n{content}"
            remaining = world_bible_char_budget - used_chars
            if len(block) > remaining:
                trunc_msg = "\n... [WORLD_BIBLE TRUNCATED TO BUDGET]"
                avail = max(0, remaining - len(trunc_msg))
                wb_blocks.append(block[:avail].rstrip() + trunc_msg)
                used_chars = world_bible_char_budget
                break
            wb_blocks.append(block)
            used_chars += len(block)

        if wb_blocks:
            sections.append("=== WORLD_BIBLE ===\n" + "\n\n".join(wb_blocks))

    return "\n\n".join(sections)


class SessionRuntime:
    """SQLite-backed dual-agent session manager with N-turn compaction."""

    _INITIALIZED_DBS: set = set()
    _INIT_LOCK = threading.Lock()

    def __init__(self, db_path: Optional[str] = None, root_dir: Optional[str] = None):
        if db_path:
            self.db_path = db_path
        else:
            base = root_dir or os.getcwd()
            self.db_path = os.path.join(base, ".whimsy", "sessions.db")
        parent = os.path.dirname(os.path.abspath(self.db_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        self._init_db()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, timeout=15.0)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
        finally:
            conn.close()

    def _init_db(self) -> None:
        abs_db = os.path.abspath(self.db_path)
        with self._INIT_LOCK:
            if abs_db in self._INITIALIZED_DBS and os.path.exists(abs_db):
                return
            with self._connect() as conn:
                conn.execute("PRAGMA journal_mode=WAL;")
                conn.execute(
                    """
                    CREATE TABLE IF NOT EXISTS sessions (
                        campaign_id TEXT NOT NULL,
                        role TEXT NOT NULL,
                        session_id TEXT NOT NULL,
                        campaign_path TEXT NOT NULL,
                        provider TEXT NOT NULL,
                        turns_since_compaction INTEGER NOT NULL DEFAULT 0,
                        compaction_interval_turns INTEGER NOT NULL DEFAULT 15,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL,
                        PRIMARY KEY (campaign_id, role)
                    )
                    """
                )
                conn.commit()
            self._INITIALIZED_DBS.add(abs_db)

    def get_session(self, campaign_id: str, role: str) -> Optional[Dict[str, Any]]:
        norm_role = normalize_role(role)
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM sessions WHERE campaign_id = ? AND role = ?",
                (campaign_id, norm_role),
            ).fetchone()
        return dict(row) if row else None

    def list_sessions(self, campaign_id: Optional[str] = None) -> List[Dict[str, Any]]:
        with self._connect() as conn:
            if campaign_id:
                rows = conn.execute(
                    "SELECT * FROM sessions WHERE campaign_id = ? ORDER BY role",
                    (campaign_id,),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM sessions ORDER BY campaign_id, role"
                ).fetchall()
        return [dict(r) for r in rows]

    def _upsert_session(
        self,
        campaign_id: str,
        role: str,
        session_id: str,
        campaign_path: str,
        provider: str,
        turns_since_compaction: int,
        compaction_interval_turns: int,
        created_at: Optional[str] = None,
    ) -> Dict[str, Any]:
        now = _utc_now_iso()
        c_at = created_at or now
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO sessions (
                    campaign_id, role, session_id, campaign_path, provider,
                    turns_since_compaction, compaction_interval_turns, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(campaign_id, role) DO UPDATE SET
                    session_id = excluded.session_id,
                    campaign_path = excluded.campaign_path,
                    provider = excluded.provider,
                    turns_since_compaction = excluded.turns_since_compaction,
                    compaction_interval_turns = excluded.compaction_interval_turns,
                    updated_at = excluded.updated_at
                """,
                (
                    campaign_id,
                    role,
                    session_id,
                    campaign_path,
                    provider,
                    turns_since_compaction,
                    compaction_interval_turns,
                    c_at,
                    now,
                ),
            )
            conn.commit()
        return self.get_session(campaign_id, role)  # type: ignore[return-value]

    def get_or_start_session(
        self,
        campaign_id: str,
        role: str,
        campaign_path: str,
        provider: str,
        system_prompt: str = "",
        compaction_interval_turns: Optional[int] = None,
        adapter: Optional[SessionAdapter] = None,
    ) -> Dict[str, Any]:
        norm_role = normalize_role(role)
        existing = self.get_session(campaign_id, norm_role)
        interval = resolve_compaction_interval(
            campaign_path,
            request_override=compaction_interval_turns,
            db_value=existing.get("compaction_interval_turns") if existing else None,
        )

        if (
            existing
            and existing.get("session_id")
            and existing.get("provider") == provider
            and existing.get("campaign_path") == campaign_path
        ):
            if interval != existing.get("compaction_interval_turns"):
                return self._upsert_session(
                    campaign_id=campaign_id,
                    role=norm_role,
                    session_id=existing["session_id"],
                    campaign_path=campaign_path,
                    provider=provider,
                    turns_since_compaction=existing["turns_since_compaction"],
                    compaction_interval_turns=interval,
                    created_at=existing["created_at"],
                )
            return existing

        active_adapter = adapter or get_adapter(provider)
        if existing and existing.get("session_id"):
            try:
                old_adapter = get_adapter(existing["provider"])
                old_adapter.close_session(existing["session_id"], campaign_path=existing["campaign_path"])
            except Exception:
                pass

        bootstrap_prompt = system_prompt or build_cold_start_working_set(campaign_path, role=norm_role)
        started = active_adapter.start_session(
            campaign_path=campaign_path,
            role=norm_role,
            system_prompt=bootstrap_prompt,
        )
        return self._upsert_session(
            campaign_id=campaign_id,
            role=norm_role,
            session_id=started["session_id"],
            campaign_path=campaign_path,
            provider=provider,
            turns_since_compaction=0,
            compaction_interval_turns=interval,
        )

    def send_turn(
        self,
        campaign_id: str,
        role: str,
        campaign_path: str,
        provider: str,
        prompt: str,
        system_prompt: str = "",
        compaction_interval_turns: Optional[int] = None,
        adapter: Optional[SessionAdapter] = None,
        count_turn: bool = True,
    ) -> Dict[str, Any]:
        norm_role = normalize_role(role)
        active_adapter = adapter or get_adapter(provider)
        session = self.get_or_start_session(
            campaign_id=campaign_id,
            role=norm_role,
            campaign_path=campaign_path,
            provider=provider,
            system_prompt=system_prompt,
            compaction_interval_turns=compaction_interval_turns,
            adapter=active_adapter,
        )

        response_text = active_adapter.send_turn(
            session_id=session["session_id"],
            prompt=prompt,
            campaign_path=campaign_path,
            role=norm_role,
        )

        if not count_turn:
            return {
                "response": response_text,
                "session": session,
                "compacted": False,
            }

        updated, compacted = self.record_turn_and_maybe_compact(
            campaign_id=campaign_id,
            role=norm_role,
            campaign_path=campaign_path,
            provider=provider,
            compaction_interval_turns=compaction_interval_turns,
            adapter=active_adapter,
        )
        return {
            "response": response_text,
            "session": updated,
            "compacted": compacted,
        }

    def record_turn_and_maybe_compact(
        self,
        campaign_id: str,
        role: str,
        campaign_path: str,
        provider: str,
        compaction_interval_turns: Optional[int] = None,
        adapter: Optional[SessionAdapter] = None,
    ) -> Tuple[Dict[str, Any], bool]:
        norm_role = normalize_role(role)
        session = self.get_session(campaign_id, norm_role)
        if not session:
            raise ValueError(f"No active session found for ({campaign_id}, {norm_role}).")

        new_turns = int(session["turns_since_compaction"]) + 1
        interval = resolve_compaction_interval(
            campaign_path,
            request_override=compaction_interval_turns,
            db_value=session.get("compaction_interval_turns"),
        )
        updated = self._upsert_session(
            campaign_id=campaign_id,
            role=norm_role,
            session_id=session["session_id"],
            campaign_path=campaign_path,
            provider=provider,
            turns_since_compaction=new_turns,
            compaction_interval_turns=interval,
            created_at=session["created_at"],
        )

        compacted = False
        if new_turns >= interval:
            updated = self.compact_session(
                campaign_id=campaign_id,
                role=norm_role,
                campaign_path=campaign_path,
                provider=provider,
                compaction_interval_turns=interval,
                adapter=adapter,
            )
            compacted = True

        return updated, compacted

    def compact_session(
        self,
        campaign_id: str,
        role: str,
        campaign_path: Optional[str] = None,
        provider: Optional[str] = None,
        compaction_interval_turns: Optional[int] = None,
        adapter: Optional[SessionAdapter] = None,
    ) -> Dict[str, Any]:
        norm_role = normalize_role(role)
        existing = self.get_session(campaign_id, norm_role)
        eff_path = campaign_path or (existing["campaign_path"] if existing else "")
        eff_provider = provider or (existing["provider"] if existing else "local-antigravity")
        interval = resolve_compaction_interval(
            eff_path,
            request_override=compaction_interval_turns,
            db_value=existing.get("compaction_interval_turns") if existing else None,
        )
        rehydration_prompt = build_cold_start_working_set(eff_path, role=norm_role)
        active_adapter = adapter or get_adapter(eff_provider)

        if existing and existing.get("session_id"):
            compact_res = active_adapter.compact_session(
                session_id=existing["session_id"],
                campaign_path=eff_path,
                role=norm_role,
                rehydration_prompt=rehydration_prompt,
            )
            new_sid = compact_res["session_id"]
            created_at = existing["created_at"]
        else:
            started = active_adapter.start_session(
                campaign_path=eff_path,
                role=norm_role,
                system_prompt=rehydration_prompt,
            )
            new_sid = started["session_id"]
            created_at = None

        return self._upsert_session(
            campaign_id=campaign_id,
            role=norm_role,
            session_id=new_sid,
            campaign_path=eff_path,
            provider=eff_provider,
            turns_since_compaction=0,
            compaction_interval_turns=interval,
            created_at=created_at,
        )

    def reset_session(
        self,
        campaign_id: str,
        role: Optional[str] = None,
    ) -> List[str]:
        if role and role.strip().lower() != "all":
            roles_to_clear = [normalize_role(role)]
        else:
            roles_to_clear = list(VALID_ROLES)

        cleared: List[str] = []
        for r in roles_to_clear:
            existing = self.get_session(campaign_id, r)
            if existing:
                try:
                    adapter = get_adapter(existing["provider"])
                    adapter.close_session(existing["session_id"], campaign_path=existing["campaign_path"])
                except Exception:
                    pass
                with self._connect() as conn:
                    conn.execute(
                        "DELETE FROM sessions WHERE campaign_id = ? AND role = ?",
                        (campaign_id, r),
                    )
                    conn.commit()
                cleared.append(r)
        return cleared
