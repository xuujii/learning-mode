import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "codex-marketplace/whiteboard-classroom"))
import server
from mcp_server import checkpoint


class StoryboardTests(unittest.TestCase):
    def setUp(self):
        self.action = dict(kind="bar", x=120, y=150, toX=0, toY=0, text="", color="blue",
                           points=[[300, 150], [200, 150]], object_id="amount")
        self.beat = dict(camera=[450, 260, 100], caption="一半留下。", actions=[self.action])
        self.plan = dict(title="数量", chapters=[dict(title="缩小", beats=[self.beat])],
                         quiz=dict(question="多少？", options=["一半", "全部"], answer=0, explanation="缩短"))

    def test_bar_can_shrink_and_survive_followup(self):
        server.validate(self.plan)
        _, _, opening = checkpoint(self.plan)
        self.assertEqual(opening[0]["points"], [[200, 150], [200, 150]])
        self.assertEqual(self.action["points"][0], [300, 150])

    def test_bar_requires_two_horizontal_tips(self):
        self.action["points"][1][1] = 300
        with self.assertRaisesRegex(ValueError, "水平"):
            server.validate(self.plan)

if __name__ == "__main__":
    unittest.main()
