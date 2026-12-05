"""Generate the MCP launch configuration for this local checkout."""
import json
from pathlib import Path
import sys

root = Path(__file__).resolve().parent
plugin = root / "codex-marketplace" / "whiteboard-classroom"
config = {"mcpServers": {"whiteboard_classroom": {
    "command": sys.executable,
    "args": ["-B", "-X", "utf8", str(plugin / "mcp_server.py"), str(root)],
}}}
target = plugin / ".mcp.json"
target.write_text(json.dumps(config, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
print(target)
