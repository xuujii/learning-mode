"""Offline regression tests. The voice stub never contacts the paid service."""
from pathlib import Path
import sys
import unittest
import tempfile
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT), str(ROOT / "codex-marketplace" / "whiteboard-classroom")]
import server
from mcp_server import checkpoint


def fixture():
    return {"chapters":[{"beats":[{"caption":"短字幕","narration":"第一句。第二句。",
             "actions":[{"kind":"label","cue":"第二句"}]}]}]}


class NarrationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.enterContext(patch.object(server,"LIBRARY",Path(self.tmp.name)))
        self.plan = fixture()
        self.beat = self.plan["chapters"][0]["beats"][0]
        server.build_timeline(self.plan)

    def test_hold_preserves_both_clips(self):
        with patch.object(server.voice,"record",return_value=[bytes(2*server.voice.RATE)]) as record:
            _, first = server.voice_asset(self.plan)
            self.beat["hold_seconds"]=3
            server.build_timeline(self.plan)
            _, next_track = server.voice_asset(self.plan)
            self.assertEqual(record.call_count,2)
            self.assertAlmostEqual(first["timings"][0]["anchors"]["第二句"],1.16)
            self.assertAlmostEqual(next_track["duration"]-first["duration"],3)
            self.assertEqual(server.voice_usage(self.plan)["uncached_segments"],0)

    def test_retry_only_missing_audio(self):
        with patch.object(server.voice,"record",side_effect=[[bytes(20)],RuntimeError("retry"),[bytes(20)]]) as record:
            with self.assertRaises(RuntimeError):
                server.voice_asset(self.plan)
            self.assertEqual(server.voice_usage(self.plan)["uncached_segments"],1)
            server.voice_asset(self.plan)
            self.assertEqual(record.call_count,3)

    def test_unconfigured(self):
        with patch.object(server.voice,"available",return_value=False):
            self.assertEqual(server.prepare_narration(self.plan)[2]["status"],"setup_required")

    def test_chapter_lead(self):
        self.plan["chapters"].extend(fixture()["chapters"])
        server.build_timeline(self.plan)
        with patch.object(server.voice,"record",return_value=[bytes(2*server.voice.RATE)]):
            _, track=server.voice_asset(self.plan)
            for beat in track["timings"]:
                self.assertAlmostEqual(beat["anchors"]["第二句"],2.96)


class PauseTest(unittest.TestCase):
    def test_route_and_unseen_formula(self):
        plan=fixture()
        beat=plan["chapters"][0]["beats"][0]
        beat["actions"]=[{"kind":"travel","points":[[0,0],[20,0],[20,80]],"object_id":"v"},
                         {"kind":"label","text":"答案"}]
        _,_,opening=checkpoint(plan,1,1,[.5,0])
        self.assertEqual(len(opening),1)
        self.assertEqual(opening[0]["points"][-1],[20,30])
        self.assertEqual(checkpoint(plan)[2][0]["points"][-1],[20,80])
        with self.assertRaises(ValueError):
            checkpoint(plan,1,1,[.5])

    def test_page_reset_and_bar(self):
        plan=fixture()
        plan["opening"]=[{"kind":"label","text":"上一页"}]
        beat=plan["chapters"][0]["beats"][0]
        beat.update(new_page=True,actions=[{"kind":"bar","points":[[10,5],[50,5]]}])
        _,_,opening=checkpoint(plan,1,1,[.25])
        self.assertEqual(len(opening),1)
        self.assertEqual(opening[0]["points"][-1],[20,5])
