"""
Pluggable local agent provider adapters (Issue #72).

Provides a unified SessionAdapter interface and provider registry for:
- local-antigravity
- opencode
- claude-code
- orca
- gemini-cli
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import urllib.error
import urllib.parse
import urllib.request
import uuid
from abc import ABC, abstractmethod
from typing import Any, Dict, List, Optional, Type


class SessionAdapterError(RuntimeError):
    """Structured error raised by local agent session adapters."""

    def __init__(
        self,
        message: str,
        code: str = "SESSION_ERROR",
        provider: str = "",
        details: Optional[Dict[str, Any]] = None,
    ):
        super().__init__(message)
        self.message = message
        self.code = code
        self.provider = provider
        self.details = details or {}

    def to_dict(self) -> Dict[str, Any]:
        return {
            "error": self.code,
            "message": self.message,
            "provider": self.provider,
            "details": self.details,
        }


class ProviderUnavailableError(SessionAdapterError):
    """Raised when a local CLI binary or daemon endpoint is not available."""

    def __init__(self, provider: str, message: str, details: Optional[Dict[str, Any]] = None):
        super().__init__(
            message=message,
            code="PROVIDER_UNAVAILABLE",
            provider=provider,
            details=details,
        )


class SessionTimeoutError(SessionAdapterError):
    """Raised when a local CLI or HTTP session call times out."""

    def __init__(self, provider: str, message: str, details: Optional[Dict[str, Any]] = None):
        super().__init__(
            message=message,
            code="SESSION_TIMEOUT",
            provider=provider,
            details=details,
        )


class SessionInvocationError(SessionAdapterError):
    """Raised when a local CLI or HTTP session call returns an error."""

    def __init__(self, provider: str, message: str, details: Optional[Dict[str, Any]] = None):
        super().__init__(
            message=message,
            code="SESSION_INVOCATION_ERROR",
            provider=provider,
            details=details,
        )


class SessionAdapter(ABC):
    """Abstract base class for long-lived local agent session adapters."""

    provider_name: str = "base"
    display_name: str = "Base Adapter"
    supports_native_compaction: bool = False

    def __init__(self, timeout: int = 120):
        self.timeout = timeout

    @abstractmethod
    def start_session(
        self,
        campaign_path: str,
        role: str,
        system_prompt: str = "",
        **kwargs: Any,
    ) -> Dict[str, Any]:
        """Start a new session rooted in campaign_path and return metadata including session_id."""

    @abstractmethod
    def send_turn(
        self,
        session_id: str,
        prompt: str,
        campaign_path: str = "",
        role: str = "active_gm",
        **kwargs: Any,
    ) -> str:
        """Send a turn or consultation prompt to an existing session and return the response text."""

    def compact_session(
        self,
        session_id: str,
        campaign_path: str = "",
        role: str = "active_gm",
        rehydration_prompt: str = "",
        **kwargs: Any,
    ) -> Dict[str, Any]:
        """
        Compact or roll over a session.
        Adapters with native compaction override this; otherwise close + start fresh.
        """
        self.close_session(session_id, campaign_path=campaign_path)
        started = self.start_session(
            campaign_path=campaign_path,
            role=role,
            system_prompt=rehydration_prompt,
            **kwargs,
        )
        return {
            "session_id": started["session_id"],
            "compacted": True,
            "native": False,
        }

    def close_session(
        self,
        session_id: str,
        campaign_path: str = "",
        **kwargs: Any,
    ) -> bool:
        """Close/terminate an existing session. Default is a no-op returning True."""
        return True

    def _run_subprocess(
        self,
        args: List[str],
        cwd: Optional[str] = None,
        stdin_text: Optional[str] = None,
    ) -> str:
        effective_cwd = cwd if cwd and os.path.isdir(cwd) else None
        try:
            proc = subprocess.run(
                args,
                cwd=effective_cwd,
                input=stdin_text,
                capture_output=True,
                text=True,
                timeout=self.timeout,
                encoding="utf-8",
                errors="replace",
            )
        except FileNotFoundError as exc:
            raise ProviderUnavailableError(
                self.provider_name,
                f"Local CLI '{args[0]}' is not installed or not on PATH.",
                {"command": args[0]},
            ) from exc
        except subprocess.TimeoutExpired as exc:
            raise SessionTimeoutError(
                self.provider_name,
                f"Provider '{self.provider_name}' timed out after {self.timeout}s.",
                {"command": args[0], "timeout": self.timeout},
            ) from exc
        except OSError as exc:
            raise SessionInvocationError(
                self.provider_name,
                f"OS error invoking '{args[0]}': {exc}",
                {"command": args[0], "errno": getattr(exc, "errno", None)},
            ) from exc

        if proc.returncode != 0:
            stderr = (proc.stderr or "").strip()
            stdout = (proc.stdout or "").strip()
            detail_msg = stderr or stdout or f"exit code {proc.returncode}"
            raise SessionInvocationError(
                self.provider_name,
                f"Provider '{self.provider_name}' failed: {detail_msg}",
                {"returncode": proc.returncode, "stderr": stderr, "stdout": stdout},
            )

        return (proc.stdout or "").strip()

    def _http_json(
        self,
        method: str,
        url: str,
        payload: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        req_headers = {"Content-Type": "application/json"}
        if headers:
            req_headers.update(headers)
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            body = ""
            try:
                body = exc.read().decode("utf-8", errors="replace")
            except Exception:
                pass
            raise SessionInvocationError(
                self.provider_name,
                f"HTTP {exc.code} from '{self.provider_name}' daemon at {url}: {body or exc.reason}",
                {"status": exc.code, "url": url, "body": body},
            ) from exc
        except (urllib.error.URLError, ConnectionError, OSError) as exc:
            if isinstance(exc, TimeoutError):
                raise SessionTimeoutError(
                    self.provider_name,
                    f"HTTP request to '{self.provider_name}' timed out at {url}.",
                    {"url": url, "timeout": self.timeout},
                ) from exc
            raise ProviderUnavailableError(
                self.provider_name,
                f"Local daemon for '{self.provider_name}' is unreachable at {url}: {exc}",
                {"url": url},
            ) from exc


class LocalAntigravityAdapter(SessionAdapter):
    """Adapter for Local Antigravity daemon (HTTP) or `agy` CLI."""

    provider_name = "local-antigravity"
    display_name = "Local Antigravity"
    supports_native_compaction = True

    def __init__(
        self,
        daemon_url: Optional[str] = None,
        binary: Optional[str] = None,
        timeout: int = 120,
    ):
        super().__init__(timeout=timeout)
        self.daemon_url = (
            daemon_url
            or os.environ.get("ANTIGRAVITY_DAEMON_URL")
            or os.environ.get("WHIMSY_ANTIGRAVITY_URL")
            or ""
        ).rstrip("/")
        self.binary = binary or os.environ.get("WHIMSY_AGY_BIN", "agy")

    def _has_cli(self) -> bool:
        return bool(shutil.which(self.binary))

    def start_session(
        self,
        campaign_path: str,
        role: str,
        system_prompt: str = "",
        **kwargs: Any,
    ) -> Dict[str, Any]:
        if self.daemon_url:
            resp = self._http_json(
                "POST",
                f"{self.daemon_url}/sessions",
                {
                    "campaign_path": campaign_path,
                    "role": role,
                    "system_prompt": system_prompt,
                },
            )
            sid = resp.get("session_id") or f"ag-{uuid.uuid4().hex[:12]}"
            return {"session_id": sid, "raw": resp}

        if self._has_cli():
            sid = f"ag-{uuid.uuid4().hex[:12]}"
            args = [self.binary, "session", "start", "--id", sid, "--role", role]
            if campaign_path:
                args.extend(["--cwd", campaign_path])
            out = self._run_subprocess(args, cwd=campaign_path, stdin_text=system_prompt or None)
            try:
                parsed = json.loads(out)
                sid = parsed.get("session_id", sid)
            except Exception:
                pass
            return {"session_id": sid}

        raise ProviderUnavailableError(
            self.provider_name,
            "Local Antigravity session runtime requires ANTIGRAVITY_DAEMON_URL or the 'agy' CLI on PATH.",
            {"daemon_url": self.daemon_url, "binary": self.binary},
        )

    def send_turn(
        self,
        session_id: str,
        prompt: str,
        campaign_path: str = "",
        role: str = "active_gm",
        **kwargs: Any,
    ) -> str:
        if self.daemon_url:
            q_sid = urllib.parse.quote(session_id, safe="")
            resp = self._http_json(
                "POST",
                f"{self.daemon_url}/sessions/{q_sid}/turn",
                {"prompt": prompt, "campaign_path": campaign_path, "role": role},
            )
            return resp.get("response") or resp.get("text") or resp.get("output") or ""

        if self._has_cli():
            args = [self.binary, "session", "send", "--id", session_id]
            out = self._run_subprocess(args, cwd=campaign_path, stdin_text=prompt)
            try:
                parsed = json.loads(out)
                return parsed.get("response") or parsed.get("text") or out
            except Exception:
                return out

        raise ProviderUnavailableError(
            self.provider_name,
            "Local Antigravity session runtime requires ANTIGRAVITY_DAEMON_URL or the 'agy' CLI on PATH.",
        )

    def compact_session(
        self,
        session_id: str,
        campaign_path: str = "",
        role: str = "active_gm",
        rehydration_prompt: str = "",
        **kwargs: Any,
    ) -> Dict[str, Any]:
        if self.daemon_url:
            q_sid = urllib.parse.quote(session_id, safe="")
            resp = self._http_json(
                "POST",
                f"{self.daemon_url}/sessions/{q_sid}/compact",
                {
                    "campaign_path": campaign_path,
                    "role": role,
                    "rehydration_prompt": rehydration_prompt,
                },
            )
            return {
                "session_id": resp.get("session_id") or session_id,
                "compacted": True,
                "native": True,
            }
        return super().compact_session(
            session_id,
            campaign_path=campaign_path,
            role=role,
            rehydration_prompt=rehydration_prompt,
            **kwargs,
        )

    def close_session(self, session_id: str, campaign_path: str = "", **kwargs: Any) -> bool:
        if self.daemon_url:
            try:
                q_sid = urllib.parse.quote(session_id, safe="")
                self._http_json("DELETE", f"{self.daemon_url}/sessions/{q_sid}")
            except SessionAdapterError:
                return False
        return True


def _extract_last_json_object(raw: str) -> Optional[Dict[str, Any]]:
    """Extract the last JSON object from CLI output that may contain prefix warnings or NDJSON."""
    if not raw:
        return None
    text = raw.strip()
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass

    for line in reversed(text.splitlines()):
        s = line.strip()
        if not s:
            continue
        try:
            parsed = json.loads(s)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            continue

    decoder = json.JSONDecoder()
    idx = text.rfind("{")
    while idx != -1:
        try:
            obj, _ = decoder.raw_decode(text[idx:])
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
        idx = text.rfind("{", 0, idx)
    return None


class OpenCodeAdapter(SessionAdapter):
    """Adapter for the `opencode` local CLI."""

    provider_name = "opencode"
    display_name = "OpenCode CLI"
    supports_native_compaction = False

    def __init__(self, binary: Optional[str] = None, timeout: int = 120):
        super().__init__(timeout=timeout)
        self.binary = binary or os.environ.get("WHIMSY_OPENCODE_BIN", "opencode")

    def _require_cli(self) -> None:
        if not shutil.which(self.binary):
            raise ProviderUnavailableError(
                self.provider_name,
                f"'{self.binary}' CLI was not found on PATH.",
                {"binary": self.binary},
            )

    @staticmethod
    def _parse_ndjson_events(out: str) -> List[Dict[str, Any]]:
        events: List[Dict[str, Any]] = []
        for line in out.splitlines():
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
                if isinstance(obj, dict):
                    events.append(obj)
            except Exception:
                continue
        return events

    def start_session(
        self,
        campaign_path: str,
        role: str,
        system_prompt: str = "",
        **kwargs: Any,
    ) -> Dict[str, Any]:
        self._require_cli()
        bootstrap = system_prompt or f"Initialized {role} session in {campaign_path}."
        args = [self.binary, "run", "--format", "json"]
        out = self._run_subprocess(args, cwd=campaign_path, stdin_text=bootstrap)
        events = self._parse_ndjson_events(out)
        sid = None
        for ev in events:
            sid = (
                ev.get("sessionID")
                or ev.get("session_id")
                or (ev.get("part", {}) if isinstance(ev.get("part"), dict) else {}).get("sessionID")
                or (ev.get("session", {}) if isinstance(ev.get("session"), dict) else {}).get("id")
            )
            if sid:
                break
        if not sid:
            raise SessionInvocationError(
                self.provider_name,
                "OpenCode CLI did not emit a valid session ID in JSON output.",
                {"stdout": out[:500]},
            )
        return {"session_id": sid}

    def send_turn(
        self,
        session_id: str,
        prompt: str,
        campaign_path: str = "",
        role: str = "active_gm",
        **kwargs: Any,
    ) -> str:
        self._require_cli()
        args = [self.binary, "run", "--session", session_id, "--format", "json"]
        out = self._run_subprocess(args, cwd=campaign_path, stdin_text=prompt)
        events = self._parse_ndjson_events(out)
        text_chunks: List[str] = []
        for ev in events:
            ev_type = ev.get("type")
            part = ev.get("part") if isinstance(ev.get("part"), dict) else {}
            if ev_type == "text" and isinstance(part.get("text"), str):
                text_chunks.append(part["text"])
            elif isinstance(ev.get("response"), str):
                text_chunks.append(ev["response"])
            elif isinstance(ev.get("text"), str):
                text_chunks.append(ev["text"])
            elif isinstance(ev.get("content"), str):
                text_chunks.append(ev["content"])
        if text_chunks:
            return "\n".join(text_chunks).strip()
        return out


class ClaudeCodeAdapter(SessionAdapter):
    """Adapter for the Anthropic `claude` (Claude Code) CLI."""

    provider_name = "claude-code"
    display_name = "Claude Code CLI"
    supports_native_compaction = False

    def __init__(self, binary: Optional[str] = None, timeout: int = 120):
        super().__init__(timeout=timeout)
        self.binary = binary or os.environ.get("WHIMSY_CLAUDE_BIN", "claude")

    def _require_cli(self) -> None:
        if not shutil.which(self.binary):
            raise ProviderUnavailableError(
                self.provider_name,
                f"'{self.binary}' CLI was not found on PATH.",
                {"binary": self.binary},
            )

    def start_session(
        self,
        campaign_path: str,
        role: str,
        system_prompt: str = "",
        **kwargs: Any,
    ) -> Dict[str, Any]:
        self._require_cli()
        sid = str(uuid.uuid4())
        bootstrap = system_prompt or f"Session initialized for role={role} in {campaign_path}."
        args = [
            self.binary,
            "-p",
            "--session-id",
            sid,
            "--output-format",
            "json",
        ]
        out = self._run_subprocess(args, cwd=campaign_path, stdin_text=bootstrap)
        parsed = _extract_last_json_object(out)
        if parsed and parsed.get("session_id"):
            sid = parsed["session_id"]
        return {"session_id": sid}

    def send_turn(
        self,
        session_id: str,
        prompt: str,
        campaign_path: str = "",
        role: str = "active_gm",
        **kwargs: Any,
    ) -> str:
        self._require_cli()
        args = [
            self.binary,
            "-p",
            "--resume",
            session_id,
            "--output-format",
            "json",
        ]
        out = self._run_subprocess(args, cwd=campaign_path, stdin_text=prompt)
        parsed = _extract_last_json_object(out)
        if parsed:
            return parsed.get("result") or parsed.get("response") or parsed.get("text") or out
        return out


class OrcaAdapter(SessionAdapter):
    """Adapter for the `orca` local CLI (`orca agent launch` / `terminal` / `agent read`) or Orca HTTP server."""

    provider_name = "orca"
    display_name = "Orca CLI"
    supports_native_compaction = False

    def __init__(
        self,
        binary: Optional[str] = None,
        api_url: Optional[str] = None,
        agent: Optional[str] = None,
        timeout: int = 120,
    ):
        super().__init__(timeout=timeout)
        self.binary = binary or os.environ.get("WHIMSY_ORCA_BIN", "orca")
        self.api_url = (api_url or os.environ.get("ORCA_API_URL") or "").rstrip("/")
        self.agent = agent or os.environ.get("WHIMSY_ORCA_AGENT", "codex")

    def _require_backend(self) -> str:
        if self.api_url:
            return "http"
        if shutil.which(self.binary):
            return "cli"
        raise ProviderUnavailableError(
            self.provider_name,
            f"Neither ORCA_API_URL nor '{self.binary}' CLI on PATH is available.",
            {"binary": self.binary, "api_url": self.api_url},
        )

    @staticmethod
    def _encode_session_handle(orca_sid: str, terminal_id: str) -> str:
        if orca_sid and terminal_id:
            return f"{orca_sid}::{terminal_id}"
        return orca_sid or terminal_id

    @staticmethod
    def _decode_session_handle(session_id: str) -> tuple:
        if "::" in session_id:
            orca_sid, terminal_id = session_id.split("::", 1)
            return orca_sid, terminal_id
        if session_id.startswith("term_"):
            return "", session_id
        return session_id, ""

    @staticmethod
    def _extract_orca_reply(parsed: Dict[str, Any], raw: str) -> str:
        res = parsed.get("result") if isinstance(parsed.get("result"), dict) else parsed
        entries = res.get("entries") or res.get("messages") or res.get("items")
        if isinstance(entries, list):
            for entry in reversed(entries):
                if not isinstance(entry, dict):
                    continue
                role = str(entry.get("role") or entry.get("author") or "").lower()
                if role in ("assistant", "agent", "model", ""):
                    txt = entry.get("text") or entry.get("content") or entry.get("message")
                    if isinstance(txt, str) and txt.strip():
                        return txt.strip()
        for key in ("response", "text", "output", "message"):
            val = res.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
        return raw

    def start_session(
        self,
        campaign_path: str,
        role: str,
        system_prompt: str = "",
        **kwargs: Any,
    ) -> Dict[str, Any]:
        mode = self._require_backend()
        fallback_sid = f"orca-{uuid.uuid4().hex[:12]}"
        if mode == "http":
            resp = self._http_json(
                "POST",
                f"{self.api_url}/sessions",
                {"campaign_path": campaign_path, "role": role, "system_prompt": system_prompt},
            )
            return {"session_id": resp.get("session_id", fallback_sid)}

        agent_id = kwargs.get("agent") or self.agent
        bootstrap = system_prompt or f"Session initialized for role={role} in {campaign_path}."
        args = [
            self.binary,
            "agent",
            "launch",
            "--agent",
            agent_id,
            "--surface",
            "terminal",
            "--prompt",
            bootstrap,
            "--json",
        ]
        if campaign_path:
            args.extend(["--worktree", f"path:{campaign_path}"])
        out = self._run_subprocess(args, cwd=campaign_path)
        parsed = _extract_last_json_object(out) or {}
        res = parsed.get("result") if isinstance(parsed.get("result"), dict) else parsed
        orca_sid = res.get("orcaSessionId") or res.get("session_id") or res.get("sessionId") or ""
        terminal_id = res.get("terminalId") or res.get("terminal_id") or ""
        if terminal_id:
            try:
                self._run_subprocess(
                    [
                        self.binary,
                        "terminal",
                        "wait",
                        "--terminal",
                        terminal_id,
                        "--for",
                        "tui-idle",
                        "--timeout-ms",
                        str(min(self.timeout, 60) * 1000),
                        "--json",
                    ],
                    cwd=campaign_path,
                )
            except SessionAdapterError:
                pass
        sid = self._encode_session_handle(orca_sid, terminal_id) or fallback_sid
        return {"session_id": sid, "raw": res}

    def send_turn(
        self,
        session_id: str,
        prompt: str,
        campaign_path: str = "",
        role: str = "active_gm",
        **kwargs: Any,
    ) -> str:
        mode = self._require_backend()
        if mode == "http":
            q_sid = urllib.parse.quote(session_id, safe="")
            resp = self._http_json(
                "POST",
                f"{self.api_url}/sessions/{q_sid}/turn",
                {"prompt": prompt, "campaign_path": campaign_path, "role": role},
            )
            return resp.get("response") or resp.get("text") or ""

        orca_sid, terminal_id = self._decode_session_handle(session_id)
        if not terminal_id and orca_sid:
            show_out = self._run_subprocess(
                [self.binary, "agent", "show", orca_sid, "--json"],
                cwd=campaign_path,
            )
            show_parsed = _extract_last_json_object(show_out) or {}
            show_res = show_parsed.get("result") if isinstance(show_parsed.get("result"), dict) else show_parsed
            terminal_id = show_res.get("terminalId") or show_res.get("terminal_id") or ""

        if not terminal_id:
            raise SessionInvocationError(
                self.provider_name,
                f"No terminal handle associated with Orca session '{session_id}'.",
            )

        self._run_subprocess(
            [
                self.binary,
                "terminal",
                "send",
                "--terminal",
                terminal_id,
                "--text",
                prompt,
                "--enter",
                "--wait-submit",
                "10",
                "--json",
            ],
            cwd=campaign_path,
        )
        self._run_subprocess(
            [
                self.binary,
                "terminal",
                "wait",
                "--terminal",
                terminal_id,
                "--for",
                "tui-idle",
                "--timeout-ms",
                str(self.timeout * 1000),
                "--json",
            ],
            cwd=campaign_path,
        )
        if orca_sid:
            read_out = self._run_subprocess(
                [self.binary, "agent", "read", orca_sid, "--limit", "5", "--json"],
                cwd=campaign_path,
            )
            parsed = _extract_last_json_object(read_out) or {}
            return self._extract_orca_reply(parsed, read_out)
        return ""

    def close_session(self, session_id: str, campaign_path: str = "", **kwargs: Any) -> bool:
        if self.api_url:
            try:
                q_sid = urllib.parse.quote(session_id, safe="")
                self._http_json("DELETE", f"{self.api_url}/sessions/{q_sid}")
            except SessionAdapterError:
                return False
            return True
        _, terminal_id = self._decode_session_handle(session_id)
        if terminal_id and shutil.which(self.binary):
            try:
                self._run_subprocess(
                    [self.binary, "terminal", "close", "--terminal", terminal_id, "--json"],
                    cwd=campaign_path,
                )
            except SessionAdapterError:
                return False
        return True


class GeminiCliAdapter(SessionAdapter):
    """Adapter for the Google `gemini` CLI."""

    provider_name = "gemini-cli"
    display_name = "Gemini CLI"
    supports_native_compaction = False

    def __init__(self, binary: Optional[str] = None, timeout: int = 120):
        super().__init__(timeout=timeout)
        self.binary = binary or os.environ.get("WHIMSY_GEMINI_BIN", "gemini")

    def _require_cli(self) -> None:
        if not shutil.which(self.binary):
            raise ProviderUnavailableError(
                self.provider_name,
                f"'{self.binary}' CLI was not found on PATH.",
                {"binary": self.binary},
            )

    def start_session(
        self,
        campaign_path: str,
        role: str,
        system_prompt: str = "",
        **kwargs: Any,
    ) -> Dict[str, Any]:
        self._require_cli()
        bootstrap = system_prompt or f"Initialized {role} session in {campaign_path}."
        args = [self.binary, "--output-format", "json"]
        out = self._run_subprocess(args, cwd=campaign_path, stdin_text=bootstrap)
        parsed = _extract_last_json_object(out)
        if not parsed or not parsed.get("session_id"):
            raise SessionInvocationError(
                self.provider_name,
                "Gemini CLI did not return a valid JSON object with 'session_id'.",
                {"stdout": out[:500]},
            )
        return {"session_id": parsed["session_id"]}

    def send_turn(
        self,
        session_id: str,
        prompt: str,
        campaign_path: str = "",
        role: str = "active_gm",
        **kwargs: Any,
    ) -> str:
        self._require_cli()
        args = [self.binary, "--resume", session_id, "--output-format", "json"]
        out = self._run_subprocess(args, cwd=campaign_path, stdin_text=prompt)
        parsed = _extract_last_json_object(out)
        if parsed:
            return parsed.get("response") or parsed.get("text") or out
        return out


ADAPTER_REGISTRY: Dict[str, Type[SessionAdapter]] = {}


def register_adapter(name: str, adapter_cls: Type[SessionAdapter]) -> None:
    ADAPTER_REGISTRY[name] = adapter_cls


def get_adapter(provider: str, **kwargs: Any) -> SessionAdapter:
    if provider not in ADAPTER_REGISTRY:
        raise ProviderUnavailableError(
            provider,
            f"Unknown session provider '{provider}'. Available: {', '.join(sorted(ADAPTER_REGISTRY.keys()))}",
            {"available": sorted(ADAPTER_REGISTRY.keys())},
        )
    return ADAPTER_REGISTRY[provider](**kwargs)


def is_session_provider(provider: Optional[str]) -> bool:
    return bool(provider and provider in ADAPTER_REGISTRY)


def list_providers() -> List[Dict[str, Any]]:
    return [
        {
            "id": name,
            "name": getattr(cls, "display_name", name),
            "supports_native_compaction": getattr(cls, "supports_native_compaction", False),
        }
        for name, cls in ADAPTER_REGISTRY.items()
    ]


for _cls in (
    LocalAntigravityAdapter,
    OpenCodeAdapter,
    ClaudeCodeAdapter,
    OrcaAdapter,
    GeminiCliAdapter,
):
    register_adapter(_cls.provider_name, _cls)
