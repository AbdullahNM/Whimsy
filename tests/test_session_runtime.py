#!/usr/bin/env python3
"""
Unit & integration tests for Issues #71, #72, and #73:
- Long-lived dual-agent session runtime & SQLite persistence (Issue #71)
- Pluggable local agent provider adapters (Issue #72)
- Configurable N-turn compaction & Cold-Start Working Set rehydration (Issue #73)
- Engine HTTP endpoints & turn/shadow routing
"""

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from ENGINE.session_adapters import (
    ClaudeCodeAdapter,
    GeminiCliAdapter,
    LocalAntigravityAdapter,
    OpenCodeAdapter,
    OrcaAdapter,
    ProviderUnavailableError,
    SessionAdapter,
    SessionInvocationError,
    SessionTimeoutError,
    get_adapter,
    is_session_provider,
    list_providers,
    register_adapter,
)
from ENGINE.session_runtime import (
    DEFAULT_COMPACTION_INTERVAL_TURNS,
    SessionRuntime,
    build_cold_start_working_set,
    normalize_role,
    resolve_compaction_interval,
)
from tests.test_engine_server import execute_request


class FakeSessionAdapter(SessionAdapter):
    """Deterministic in-memory adapter for testing SessionRuntime & compaction."""

    provider_name = "fake-local"
    display_name = "Fake Local"

    def __init__(self, native_compaction: bool = False):
        super().__init__(timeout=30)
        self.supports_native_compaction = native_compaction
        self.started_calls = []
        self.turn_calls = []
        self.compact_calls = []
        self.closed_calls = []
        self._counter = 0

    def start_session(self, campaign_path: str, role: str, system_prompt: str = "", **kwargs):
        self._counter += 1
        sid = f"fake-sess-{role}-{self._counter}"
        self.started_calls.append(
            {"session_id": sid, "campaign_path": campaign_path, "role": role, "system_prompt": system_prompt}
        )
        return {"session_id": sid}

    def send_turn(self, session_id: str, prompt: str, campaign_path: str = "", role: str = "active_gm", **kwargs):
        self.turn_calls.append(
            {"session_id": session_id, "prompt": prompt, "campaign_path": campaign_path, "role": role}
        )
        return (
            f"Narrative response for {role} on {session_id}.\n\n"
            "### [OPTIONS & TYPABLE REFERENCE]\n"
            "1. Continue forward.\n"
            "2. Inspect surroundings.\n\n"
            "[SYS: Turn 2 | Checkpoints: 5/5]"
        )

    def compact_session(self, session_id: str, campaign_path: str = "", role: str = "active_gm", rehydration_prompt: str = "", **kwargs):
        self.compact_calls.append(
            {"session_id": session_id, "campaign_path": campaign_path, "role": role, "rehydration_prompt": rehydration_prompt}
        )
        if self.supports_native_compaction:
            return {"session_id": session_id, "compacted": True, "native": True}
        return super().compact_session(
            session_id,
            campaign_path=campaign_path,
            role=role,
            rehydration_prompt=rehydration_prompt,
            **kwargs,
        )

    def close_session(self, session_id: str, campaign_path: str = "", **kwargs):
        self.closed_calls.append({"session_id": session_id, "campaign_path": campaign_path})
        return True


def _create_mock_campaign(base_dir: str, cid: str = "test_camp") -> str:
    cdir = os.path.join(base_dir, "CAMPAIGNS", cid)
    os.makedirs(os.path.join(cdir, "GAMEPLAY"), exist_ok=True)
    os.makedirs(os.path.join(cdir, "IDEAS"), exist_ok=True)
    os.makedirs(os.path.join(cdir, "TURNS", "ACTIVE"), exist_ok=True)
    os.makedirs(os.path.join(cdir, "WORLD_BIBLE", "CORE"), exist_ok=True)
    os.makedirs(os.path.join(cdir, "WORLD_BIBLE", "LOCATIONS"), exist_ok=True)

    with open(os.path.join(cdir, "AGENTS.md"), "w", encoding="utf-8") as f:
        f.write("# Campaign Directives\nStay grounded in world rules.")
    with open(os.path.join(cdir, "GAMEPLAY", "status.json"), "w", encoding="utf-8") as f:
        json.dump(
            {
                "schema_version": 2,
                "campaign_id": cid,
                "turn": 3,
                "scene_anchor": {"location": "Grand Archive"},
            },
            f,
        )
    with open(os.path.join(cdir, "IDEAS", "agent_channel.md"), "w", encoding="utf-8") as f:
        f.write("### [MSG-001] SHADOW -> ACTIVE | Turn 3\nKeep pacing steady.")
    with open(os.path.join(cdir, "TURNS", "ACTIVE", "turn_0001.md"), "w", encoding="utf-8") as f:
        f.write("## Turn 1\nEntered the archive.")
    with open(os.path.join(cdir, "TURNS", "ACTIVE", "turn_0002.md"), "w", encoding="utf-8") as f:
        f.write("## Turn 2\nFound the brass key.")
    with open(os.path.join(cdir, "WORLD_BIBLE", "CORE", "magic_rules.md"), "w", encoding="utf-8") as f:
        f.write("# Core Magic Rules\nAll resonance obeys conservation.")
    with open(os.path.join(cdir, "WORLD_BIBLE", "LOCATIONS", "grand_archive.md"), "w", encoding="utf-8") as f:
        f.write("# Grand Archive\nVaulted stone hall of ledgers.")
    return cdir


class TestSessionAdapters(unittest.TestCase):
    def test_registry_and_unknown_provider(self):
        providers = [p["id"] for p in list_providers()]
        for expected in ("local-antigravity", "opencode", "claude-code", "orca", "gemini-cli"):
            self.assertIn(expected, providers)
            self.assertTrue(is_session_provider(expected))

        self.assertFalse(is_session_provider("nonexistent-provider"))
        with self.assertRaises(ProviderUnavailableError) as ctx:
            get_adapter("nonexistent-provider")
        self.assertEqual(ctx.exception.code, "PROVIDER_UNAVAILABLE")

    def test_opencode_adapter_success_ndjson_and_missing_cli(self):
        adapter = OpenCodeAdapter()
        with patch("shutil.which", return_value=None):
            with self.assertRaises(ProviderUnavailableError) as ctx:
                adapter.start_session("/tmp/camp", "active_gm")
            self.assertEqual(ctx.exception.provider, "opencode")

        ndjson_start = '{"type":"session","sessionID":"oc-ndjson-1"}\n{"type":"done"}\n'
        ndjson_turn = '{"type":"step_start"}\n{"type":"text","part":{"text":"You open the door."}}\n'
        mock_start = MagicMock(returncode=0, stdout=ndjson_start, stderr="")
        mock_turn = MagicMock(returncode=0, stdout=ndjson_turn, stderr="")
        with patch("shutil.which", return_value="/usr/bin/opencode"), patch(
            "subprocess.run", side_effect=[mock_start, mock_turn]
        ) as mock_run:
            started = adapter.start_session(ROOT_DIR, "active_gm", system_prompt="Boot")
            self.assertEqual(started["session_id"], "oc-ndjson-1")
            # Ensure --session was NOT passed on start_session and prompt went via stdin
            self.assertNotIn("--session", mock_run.call_args_list[0][0][0])
            self.assertEqual(mock_run.call_args_list[0][1]["input"], "Boot")

            reply = adapter.send_turn("oc-ndjson-1", "Open door", campaign_path=ROOT_DIR)
            self.assertEqual(reply, "You open the door.")
            self.assertIn("--format", mock_run.call_args_list[1][0][0])
            self.assertEqual(mock_run.call_args_list[1][1]["input"], "Open door")

    def test_oserror_in_subprocess_raises_invocation_error(self):
        adapter = ClaudeCodeAdapter()
        with patch("shutil.which", return_value="/usr/bin/claude"), patch(
            "subprocess.run", side_effect=OSError(206, "Filename or extension is too long")
        ):
            with self.assertRaises(SessionInvocationError) as ctx:
                adapter.send_turn("sid-1", "x" * 100)
            self.assertEqual(ctx.exception.code, "SESSION_INVOCATION_ERROR")

    def test_gemini_cli_prefix_warnings_and_missing_session_id(self):
        gem = GeminiCliAdapter()
        noisy_out = 'WARNING: experimental flag\n{"session_id": "gem-42", "ok": true}\n'
        mock_gem_start = MagicMock(returncode=0, stdout=noisy_out, stderr="")
        mock_gem_turn = MagicMock(returncode=0, stdout='{"response": "Gemini reply"}', stderr="")
        with patch("shutil.which", return_value="/usr/bin/gemini"), patch(
            "subprocess.run", side_effect=[mock_gem_start, mock_gem_turn]
        ):
            self.assertEqual(gem.start_session(ROOT_DIR, "active_gm")["session_id"], "gem-42")
            self.assertEqual(gem.send_turn("gem-42", "hello"), "Gemini reply")

        mock_bad = MagicMock(returncode=0, stdout="not json at all", stderr="")
        with patch("shutil.which", return_value="/usr/bin/gemini"), patch(
            "subprocess.run", return_value=mock_bad
        ):
            with self.assertRaises(SessionInvocationError):
                gem.start_session(ROOT_DIR, "active_gm")

    def test_orca_http_mode_and_local_antigravity_cli_fallback(self):
        class FakeHTTPResp:
            def __init__(self, body_dict):
                self._raw = json.dumps(body_dict).encode("utf-8")

            def read(self):
                return self._raw

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        orca = OrcaAdapter(api_url="http://127.0.0.1:8098")
        with patch(
            "urllib.request.urlopen",
            side_effect=[
                FakeHTTPResp({"session_id": "orca/1"}),
                FakeHTTPResp({"response": "Orca HTTP reply"}),
                FakeHTTPResp({"closed": True}),
            ],
        ) as mock_open:
            sid = orca.start_session(ROOT_DIR, "active_gm")["session_id"]
            self.assertEqual(sid, "orca/1")
            self.assertEqual(orca.send_turn(sid, "hi"), "Orca HTTP reply")
            self.assertTrue(orca.close_session(sid))
            # Verify URL quoting on session_id containing '/'
            self.assertIn("orca%2F1", mock_open.call_args_list[1][0][0].full_url)
            self.assertEqual(mock_open.call_args_list[2][0][0].get_method(), "DELETE")

        ag = LocalAntigravityAdapter(daemon_url=None, binary="agy")
        mock_ag_start = MagicMock(returncode=0, stdout='{"session_id": "agy-cli-1"}', stderr="")
        mock_ag_turn = MagicMock(returncode=0, stdout='{"text": "Agy CLI reply"}', stderr="")
        with patch("shutil.which", return_value="/usr/bin/agy"), patch(
            "subprocess.run", side_effect=[mock_ag_start, mock_ag_turn]
        ):
            self.assertEqual(ag.start_session(ROOT_DIR, "active_gm")["session_id"], "agy-cli-1")
            self.assertEqual(ag.send_turn("agy-cli-1", "act"), "Agy CLI reply")

    def test_orca_cli_real_commands(self):
        orca = OrcaAdapter(binary="orca", api_url="", agent="codex")
        launch_resp = MagicMock(
            returncode=0,
            stdout=json.dumps({"ok": True, "result": {"orcaSessionId": "orca_session_id:abc", "terminalId": "term_42"}}),
            stderr="",
        )
        wait_resp = MagicMock(returncode=0, stdout='{"ok": true}', stderr="")
        send_resp = MagicMock(returncode=0, stdout='{"ok": true}', stderr="")
        read_resp = MagicMock(
            returncode=0,
            stdout=json.dumps({"ok": True, "result": {"entries": [{"role": "user", "text": "act"}, {"role": "assistant", "text": "Orca agent reply"}]}}),
            stderr="",
        )
        close_resp = MagicMock(returncode=0, stdout='{"ok": true}', stderr="")

        with patch("shutil.which", return_value="/usr/bin/orca"), patch(
            "subprocess.run",
            side_effect=[launch_resp, wait_resp, send_resp, wait_resp, read_resp, close_resp],
        ) as mock_run:
            started = orca.start_session(ROOT_DIR, "active_gm", system_prompt="Boot")
            self.assertEqual(started["session_id"], "orca_session_id:abc::term_42")
            launch_cmd = mock_run.call_args_list[0][0][0]
            self.assertEqual(launch_cmd[:4], ["orca", "agent", "launch", "--agent"])
            self.assertIn("--worktree", launch_cmd)

            reply = orca.send_turn(started["session_id"], "act", campaign_path=ROOT_DIR)
            self.assertEqual(reply, "Orca agent reply")
            send_cmd = mock_run.call_args_list[2][0][0]
            self.assertEqual(send_cmd[:5], ["orca", "terminal", "send", "--terminal", "term_42"])

            self.assertTrue(orca.close_session(started["session_id"]))
            close_cmd = mock_run.call_args_list[5][0][0]
            self.assertEqual(close_cmd[:5], ["orca", "terminal", "close", "--terminal", "term_42"])

    def test_claude_code_adapter_timeout_and_error(self):
        adapter = ClaudeCodeAdapter(timeout=5)
        with patch("shutil.which", return_value="/usr/bin/claude"), patch(
            "subprocess.run", side_effect=subprocess.TimeoutExpired(cmd="claude", timeout=5)
        ):
            with self.assertRaises(SessionTimeoutError) as ctx:
                adapter.send_turn("sid-1", "hi")
            self.assertEqual(ctx.exception.code, "SESSION_TIMEOUT")

        mock_fail = MagicMock(returncode=1, stdout="", stderr="auth missing")
        with patch("shutil.which", return_value="/usr/bin/claude"), patch(
            "subprocess.run", return_value=mock_fail
        ):
            with self.assertRaises(SessionInvocationError) as ctx:
                adapter.start_session(ROOT_DIR, "active_gm")
            self.assertIn("auth missing", ctx.exception.message)

    def test_gemini_cli_and_orca_cli_adapters(self):
        gem = GeminiCliAdapter()
        mock_gem_start = MagicMock(returncode=0, stdout='{"session_id": "gem-42"}', stderr="")
        mock_gem_turn = MagicMock(returncode=0, stdout='{"response": "Gemini reply"}', stderr="")
        with patch("shutil.which", return_value="/usr/bin/gemini"), patch(
            "subprocess.run", side_effect=[mock_gem_start, mock_gem_turn]
        ):
            self.assertEqual(gem.start_session(ROOT_DIR, "active_gm")["session_id"], "gem-42")
            self.assertEqual(gem.send_turn("gem-42", "hello"), "Gemini reply")

        orca = OrcaAdapter()
        mock_orca_start = MagicMock(returncode=0, stdout='{"session_id": "orca-7"}', stderr="")
        mock_orca_show = MagicMock(returncode=0, stdout='{"result": {"terminalId": "term_7"}}', stderr="")
        mock_orca_ok = MagicMock(returncode=0, stdout='{"ok": true}', stderr="")
        mock_orca_read = MagicMock(returncode=0, stdout="Plaintext orca reply", stderr="")
        with patch("shutil.which", return_value="/usr/bin/orca"), patch(
            "subprocess.run", side_effect=[mock_orca_start, mock_orca_show, mock_orca_ok, mock_orca_ok, mock_orca_read]
        ):
            self.assertEqual(orca.start_session(ROOT_DIR, "shadow_narrator")["session_id"], "orca-7")
            self.assertEqual(orca.send_turn("orca-7", "check pacing"), "Plaintext orca reply")

    def test_local_antigravity_http_daemon_and_native_compaction(self):
        adapter = LocalAntigravityAdapter(daemon_url="http://127.0.0.1:8099")

        class FakeHTTPResp:
            def __init__(self, body_dict):
                self._raw = json.dumps(body_dict).encode("utf-8")

            def read(self):
                return self._raw

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        with patch(
            "urllib.request.urlopen",
            side_effect=[
                FakeHTTPResp({"session_id": "ag-100"}),
                FakeHTTPResp({"response": "Turn output"}),
                FakeHTTPResp({"session_id": "ag-100"}),
            ],
        ):
            started = adapter.start_session(ROOT_DIR, "active_gm")
            self.assertEqual(started["session_id"], "ag-100")
            self.assertEqual(adapter.send_turn("ag-100", "Act"), "Turn output")
            compacted = adapter.compact_session("ag-100", rehydration_prompt="Rehydrate")
            self.assertTrue(compacted["native"])
            self.assertEqual(compacted["session_id"], "ag-100")


class TestSessionRuntimeAndCompaction(unittest.TestCase):
    def test_dual_agent_persistence_and_resume(self):
        with tempfile.TemporaryDirectory() as tmp:
            cdir = _create_mock_campaign(tmp, "camp_a")
            db_path = os.path.join(tmp, "sessions.db")
            fake = FakeSessionAdapter(native_compaction=False)

            rt1 = SessionRuntime(db_path=db_path)
            res1 = rt1.send_turn("camp_a", "active_gm", cdir, "fake-local", "Turn 1", adapter=fake)
            res2 = rt1.send_turn("camp_a", "shadow_narrator", cdir, "fake-local", "Advise", adapter=fake)

            self.assertNotEqual(res1["session"]["session_id"], res2["session"]["session_id"])
            self.assertEqual(res1["session"]["turns_since_compaction"], 1)
            self.assertEqual(res2["session"]["turns_since_compaction"], 1)
            self.assertEqual(len(fake.started_calls), 2)

            # New SessionRuntime instance resumes existing session IDs from SQLite
            rt2 = SessionRuntime(db_path=db_path)
            res3 = rt2.send_turn("camp_a", "active_gm", cdir, "fake-local", "Turn 2", adapter=fake)
            self.assertEqual(res3["session"]["session_id"], res1["session"]["session_id"])
            self.assertEqual(res3["session"]["turns_since_compaction"], 2)
            # No additional start_session call was made
            self.assertEqual(len(fake.started_calls), 2)

    def test_compaction_interval_resolution_priority(self):
        with tempfile.TemporaryDirectory() as tmp:
            cdir = _create_mock_campaign(tmp, "camp_cfg")
            self.assertEqual(resolve_compaction_interval(cdir), DEFAULT_COMPACTION_INTERVAL_TURNS)

            with open(os.path.join(cdir, "campaign_config.json"), "w", encoding="utf-8") as f:
                json.dump({"id": "camp_cfg", "compaction_interval_turns": 9}, f)
            self.assertEqual(resolve_compaction_interval(cdir), 9)

            with open(os.path.join(cdir, "CONFIG.yaml"), "w", encoding="utf-8") as f:
                f.write("campaign_id: camp_cfg\ncompaction_interval_turns: 6 # inline comment\n")
            self.assertEqual(resolve_compaction_interval(cdir), 6)

            # Request override takes highest priority, and <= 0 raises ValueError
            self.assertEqual(resolve_compaction_interval(cdir, request_override=3), 3)
            with self.assertRaises(ValueError):
                resolve_compaction_interval(cdir, request_override=0)
            with self.assertRaises(ValueError):
                resolve_compaction_interval(cdir, request_override=-2)

    def test_provider_switch_closes_old_session_and_native_compaction(self):
        with tempfile.TemporaryDirectory() as tmp:
            cdir = _create_mock_campaign(tmp, "camp_switch")
            db_path = os.path.join(tmp, "sessions.db")
            fake_a = FakeSessionAdapter(native_compaction=True)
            fake_b = FakeSessionAdapter(native_compaction=False)
            register_adapter("fake-a", lambda **kw: fake_a)
            register_adapter("fake-b", lambda **kw: fake_b)
            try:
                rt = SessionRuntime(db_path=db_path)
                r1 = rt.send_turn("camp_switch", "active_gm", cdir, "fake-a", "T1", compaction_interval_turns=2)
                sid_a = r1["session"]["session_id"]
                # 2nd turn triggers native compaction (same session_id retained, not closed)
                r2 = rt.send_turn("camp_switch", "active_gm", cdir, "fake-a", "T2", compaction_interval_turns=2)
                self.assertTrue(r2["compacted"])
                self.assertEqual(r2["session"]["session_id"], sid_a)
                self.assertEqual(len(fake_a.compact_calls), 1)
                self.assertEqual(len(fake_a.closed_calls), 0)

                # Switching provider closes old session on fake-a and starts new on fake-b
                r3 = rt.send_turn("camp_switch", "active_gm", cdir, "fake-b", "T3", compaction_interval_turns=5)
                self.assertEqual(len(fake_a.closed_calls), 1)
                self.assertEqual(fake_a.closed_calls[0]["session_id"], sid_a)
                self.assertEqual(len(fake_b.started_calls), 1)
                self.assertEqual(r3["session"]["provider"], "fake-b")
            finally:
                from ENGINE.session_adapters import ADAPTER_REGISTRY
                ADAPTER_REGISTRY.pop("fake-a", None)
                ADAPTER_REGISTRY.pop("fake-b", None)

    def test_n_turn_compaction_and_cold_start_rehydration(self):
        with tempfile.TemporaryDirectory() as tmp:
            cdir = _create_mock_campaign(tmp, "camp_compact")
            with open(os.path.join(cdir, "CONFIG.yaml"), "w", encoding="utf-8") as f:
                f.write("campaign_id: camp_compact\ncompaction_interval_turns: 3\n")

            db_path = os.path.join(tmp, "sessions.db")
            fake = FakeSessionAdapter(native_compaction=False)
            rt = SessionRuntime(db_path=db_path)

            r1 = rt.send_turn("camp_compact", "active_gm", cdir, "fake-local", "A1", adapter=fake)
            self.assertFalse(r1["compacted"])
            self.assertEqual(r1["session"]["turns_since_compaction"], 1)
            first_sid = r1["session"]["session_id"]

            r2 = rt.send_turn("camp_compact", "active_gm", cdir, "fake-local", "A2", adapter=fake)
            self.assertFalse(r2["compacted"])
            self.assertEqual(r2["session"]["turns_since_compaction"], 2)

            # 3rd turn hits compaction_interval_turns=3 -> triggers close + start + rehydration
            r3 = rt.send_turn("camp_compact", "active_gm", cdir, "fake-local", "A3", adapter=fake)
            self.assertTrue(r3["compacted"])
            self.assertEqual(r3["session"]["turns_since_compaction"], 0)
            self.assertNotEqual(r3["session"]["session_id"], first_sid)
            self.assertEqual(len(fake.closed_calls), 1)
            self.assertEqual(fake.closed_calls[0]["session_id"], first_sid)

            # Verify Cold-Start Working Set was passed in rehydration prompt
            rehydration_prompt = fake.started_calls[-1]["system_prompt"]
            self.assertIn("AGENTS.md", rehydration_prompt)
            self.assertIn("GAMEPLAY/status.json", rehydration_prompt)
            self.assertIn("IDEAS/agent_channel.md", rehydration_prompt)
            self.assertIn("TURNS/ACTIVE", rehydration_prompt)
            self.assertIn("Found the brass key.", rehydration_prompt)

    def test_cold_start_working_set_helper(self):
        with tempfile.TemporaryDirectory() as tmp:
            cdir = _create_mock_campaign(tmp, "camp_ws")
            ws = build_cold_start_working_set(cdir, role="shadow_narrator")
            self.assertIn("ROLE: shadow_narrator", ws)
            self.assertIn("Stay grounded in world rules.", ws)
            self.assertIn("Keep pacing steady.", ws)
            self.assertIn("turn_0001.md", ws)
            self.assertIn("WORLD_BIBLE", ws)
            self.assertIn("All resonance obeys conservation.", ws)
            self.assertIn("Vaulted stone hall of ledgers.", ws)

    def test_normalize_role(self):
        self.assertEqual(normalize_role("ACTIVE"), "active_gm")
        self.assertEqual(normalize_role("shadow"), "shadow_narrator")
        with self.assertRaises(ValueError):
            normalize_role("unknown_role")


class TestEngineSessionEndpoints(unittest.TestCase):
    def test_session_endpoints_and_turn_shadow_routing(self):
        with tempfile.TemporaryDirectory() as tmp:
            cdir = _create_mock_campaign(tmp, "camp_http")
            db_path = os.path.join(tmp, "engine_sessions.db")
            fake_adapter = FakeSessionAdapter(native_compaction=False)
            register_adapter("fake-local", lambda **kw: fake_adapter)

            try:
                with patch("ENGINE.engine.ROOT_DIR", tmp), patch.dict(os.environ, {"WHIMSY_SESSION_DB": db_path}):
                    # 1. Providers endpoint
                    status, _, body = execute_request("GET", "/api/sessions/providers")
                    self.assertEqual(status, 200)
                    providers = [p["id"] for p in json.loads(body.decode("utf-8"))["providers"]]
                    self.assertIn("opencode", providers)
                    self.assertIn("claude-code", providers)

                    # 2. /generate routed via session provider
                    gen_payload = {
                        "action": "1",
                        "campaign": "camp_http",
                        "campaign_dir": cdir,
                        "currentTurn": 1,
                        "provider": "fake-local",
                        "compaction_interval_turns": 2,
                        "commit": False,
                    }
                    status, _, body = execute_request(
                        "POST",
                        "/generate",
                        body=json.dumps(gen_payload).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertEqual(status, 200)
                    gen_data = json.loads(body.decode("utf-8"))
                    self.assertIn("session", gen_data)
                    self.assertEqual(gen_data["session"]["role"], "active_gm")
                    self.assertEqual(gen_data["session"]["turns_since_compaction"], 1)
                    self.assertFalse(gen_data["compacted"])

                    # 3. /shadow/consult routed via shadow_narrator session
                    shadow_payload = {
                        "campaign": "camp_http",
                        "campaign_dir": cdir,
                        "query": "Check pacing",
                        "provider": "fake-local",
                    }
                    status, _, body = execute_request(
                        "POST",
                        "/shadow/consult",
                        body=json.dumps(shadow_payload).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertEqual(status, 200)
                    shadow_data = json.loads(body.decode("utf-8"))
                    self.assertEqual(shadow_data["session"]["role"], "shadow_narrator")

                    # 4. /api/sessions/status lists both roles; invalid role returns 400
                    status, _, body = execute_request("GET", "/api/sessions/status?campaign=camp_http")
                    self.assertEqual(status, 200)
                    sessions = json.loads(body.decode("utf-8"))["sessions"]
                    self.assertEqual({s["role"] for s in sessions}, {"active_gm", "shadow_narrator"})

                    status, _, body = execute_request("GET", "/api/sessions/status?campaign=camp_http&role=invalid")
                    self.assertEqual(status, 400)
                    self.assertIn("error", json.loads(body.decode("utf-8")))

                    # 5. /api/sessions/compact compacts active_gm
                    status, _, body = execute_request(
                        "POST",
                        "/api/sessions/compact",
                        body=json.dumps({"campaign": "camp_http", "campaign_dir": cdir, "role": "active_gm"}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertEqual(status, 200)
                    comp_data = json.loads(body.decode("utf-8"))
                    self.assertEqual(comp_data["sessions"][0]["turns_since_compaction"], 0)

                    # 6. /api/sessions/reset clears all sessions
                    status, _, body = execute_request(
                        "POST",
                        "/api/sessions/reset",
                        body=json.dumps({"campaign": "camp_http", "role": "all"}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertEqual(status, 200)
                    reset_data = json.loads(body.decode("utf-8"))
                    self.assertEqual(set(reset_data["cleared_roles"]), {"active_gm", "shadow_narrator"})
            finally:
                from ENGINE.session_adapters import ADAPTER_REGISTRY
                ADAPTER_REGISTRY.pop("fake-local", None)

    def test_path_containment_rejects_traversal_and_escapes(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "sec_sessions.db")
            outside_dir = os.path.abspath(os.path.join(ROOT_DIR, "..", "forbidden_outside_root"))
            with patch("ENGINE.engine.ROOT_DIR", tmp), patch.dict(os.environ, {"WHIMSY_SESSION_DB": db_path}):
                for path in ("/api/sessions/status?campaign=../secret",):
                    status, _, _ = execute_request("GET", path)
                    self.assertEqual(status, 400)

                for endpoint in ("/generate", "/shadow/consult", "/api/sessions/reset", "/api/sessions/compact"):
                    status, _, _ = execute_request(
                        "POST",
                        endpoint,
                        body=json.dumps({"campaign": "../evil"}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertEqual(status, 400, f"Expected 400 for {endpoint} traversal campaign")

                    status, _, _ = execute_request(
                        "POST",
                        endpoint,
                        body=json.dumps({"campaign": "ok_camp", "root_dir": outside_dir}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertIn(status, (400, 403), f"Expected 400 or 403 for {endpoint} root_dir escape")

    def test_style_retry_with_session_provider_counts_turn_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            cdir = _create_mock_campaign(tmp, "camp_retry")
            db_path = os.path.join(tmp, "retry_sessions.db")

            class StyleRetryAdapter(FakeSessionAdapter):
                def __init__(self):
                    super().__init__()
                    self._calls = 0

                def send_turn(self, session_id, prompt, campaign_path="", role="active_gm", **kwargs):
                    self.turn_calls.append({"session_id": session_id, "prompt": prompt})
                    self._calls += 1
                    if self._calls == 1:
                        return (
                            "The lambda coefficient drifted.\n\n"
                            "### [OPTIONS & TYPABLE REFERENCE]\n1. Proceed.\n\n[SYS: Turn 2 | Checkpoints: 5/5]"
                        )
                    return (
                        "The chamber hummed quietly.\n\n"
                        "### [OPTIONS & TYPABLE REFERENCE]\n1. Proceed.\n\n[SYS: Turn 2 | Checkpoints: 5/5]"
                    )

            retry_adapter = StyleRetryAdapter()
            register_adapter("fake-retry", lambda **kw: retry_adapter)
            try:
                with patch("ENGINE.engine.ROOT_DIR", tmp), patch.dict(os.environ, {"WHIMSY_SESSION_DB": db_path}):
                    payload = {
                        "action": "1",
                        "campaign": "camp_retry",
                        "campaign_dir": cdir,
                        "currentTurn": 1,
                        "provider": "fake-retry",
                        "strict_style_enforcement": True,
                        "max_style_retries": 2,
                        "commit": False,
                    }
                    status, _, body = execute_request(
                        "POST",
                        "/generate",
                        body=json.dumps(payload).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertEqual(status, 200)
                    data = json.loads(body.decode("utf-8"))
                    self.assertEqual(data["session"]["turns_since_compaction"], 1)
                    self.assertEqual(len(retry_adapter.turn_calls), 2)
                    self.assertIn("STYLE CONTRACT CORRECTION REQUIRED", retry_adapter.turn_calls[1]["prompt"])
            finally:
                from ENGINE.session_adapters import ADAPTER_REGISTRY
                ADAPTER_REGISTRY.pop("fake-retry", None)

    def test_error_status_mapping_503_504_502(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = os.path.join(tmp, "err_sessions.db")
            with patch("ENGINE.engine.ROOT_DIR", tmp), patch.dict(os.environ, {"WHIMSY_SESSION_DB": db_path}):
                with patch("shutil.which", return_value=None):
                    status, _, body = execute_request(
                        "POST",
                        "/generate",
                        body=json.dumps({"action": "1", "campaign": "template_campaign", "currentTurn": 1, "provider": "opencode"}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertEqual(status, 503)
                    self.assertEqual(json.loads(body.decode("utf-8"))["error"], "PROVIDER_UNAVAILABLE")

                with patch("shutil.which", return_value="/usr/bin/claude"), patch(
                    "subprocess.run", side_effect=subprocess.TimeoutExpired(cmd="claude", timeout=5)
                ):
                    status, _, body = execute_request(
                        "POST",
                        "/generate",
                        body=json.dumps({"action": "1", "campaign": "template_campaign", "currentTurn": 1, "provider": "claude-code"}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertEqual(status, 504)
                    self.assertEqual(json.loads(body.decode("utf-8"))["error"], "SESSION_TIMEOUT")

                with patch("shutil.which", return_value="/usr/bin/claude"), patch(
                    "subprocess.run", return_value=MagicMock(returncode=1, stdout="", stderr="boom")
                ):
                    status, _, body = execute_request(
                        "POST",
                        "/shadow/consult",
                        body=json.dumps({"campaign": "template_campaign", "query": "hi", "provider": "claude-code"}).encode("utf-8"),
                        headers={"Content-Type": "application/json"},
                    )
                    self.assertEqual(status, 502)
                    self.assertEqual(json.loads(body.decode("utf-8"))["error"], "SESSION_INVOCATION_ERROR")


if __name__ == "__main__":
    unittest.main()
