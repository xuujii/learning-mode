"""Publish playable whiteboard lessons from the active Codex conversation."""
import asyncio
import importlib
import json
from pathlib import Path
import sys
import tempfile
import uuid
import article as web_article

from mcp import types
from mcp.server import Server
from mcp.server.stdio import stdio_server


CHECKPOINT_PROPERTIES = {
    "chapter": {"type": "integer", "minimum": 1, "description": "沿用第几章结束的白板，从 1 开始。省略时取最后一章。"},
    "beat": {"type": "integer", "minimum": 1, "description": "沿用该章的第几幕，从 1 开始。省略时取该章最后一幕。"},
}
LESSON_ID = {"type": "string", "pattern": "^(gpu|[a-f0-9]{32})$"}


def checkpoint(plan, chapter=None, beat=None):
    chapters = plan["chapters"]
    chapter = len(chapters) if chapter is None else chapter
    if not 1 <= chapter <= len(chapters):
        raise ValueError("上一讲没有这个章节。")
    beats = chapters[chapter - 1]["beats"]
    beat = len(beats) if beat is None else beat
    if not 1 <= beat <= len(beats):
        raise ValueError("该章没有这一幕。")
    page_start = max((i for i, scene in enumerate(beats[:beat]) if scene.get("new_page")), default=0)
    visible_beats = beats[page_start:beat]
    inherited = plan.get("opening", []) if chapter == 1 and page_start == 0 else []
    if chapter > 1 and not page_start and plan.get("continuous") and not plan.get("paged") and not plan.get("focus_chapters"):
        inherited = list(plan.get("opening", []))
        for earlier in chapters[:chapter - 1]:
            for scene in earlier["beats"]:
                if scene.get("new_page"):
                    inherited = []
                inherited.extend(action for action in scene["actions"] if action["kind"] != "travel" or action.get("object_id"))
    opening = inherited + [
        action for entry in visible_beats for action in entry["actions"] if action["kind"] != "travel" or action.get("object_id")
    ]
    # Only the last position of a persistent object is visible at the checkpoint.
    stable = []
    seen = set()
    for action in reversed(opening):
        identity = action.get("object_id")
        if identity:
            if identity in seen:
                continue
            seen.add(identity)
        if action["kind"] == "travel":
            end = action["points"][-1]
            action = {**action, "cue": "", "points": [end, end]}
        stable.append(action)
    return chapter, beat, list(reversed(stable))


def create_server(classroom):
    library = classroom.LIBRARY
    comics = library / "comics"
    lesson_schema = classroom.read_json(classroom.ROOT / "lesson.schema.json")
    guide = (classroom.ROOT / "生成说明.txt").read_text(encoding="utf-8").split("\n", 1)[1].strip()
    server = Server(
        "whiteboard-classroom",
        instructions=(
            "用户要求用漫画、白板或动画讲解时，利用当前对话和与问题相关的代码或报错编排课程，"
            "调用 publish_lesson，回复中用可点击的绝对文件路径交付播放器。"
            "同一对话追问上一讲时，使用上一讲返回的 lesson_id 调用 get_lesson_context，"
            "按返回的白板坐标只画新的变化，再用 previous_lesson_id 和相同章节、幕次发布续讲。"
            "根据问题的复杂度决定课程和续讲的时长。不要把同一面白板上已经存在的物件重复画一遍。" + web_article.GUIDE
        ),
    )

    def read_lesson(lesson_id):
        plan = classroom.course_file(lesson_id)
        if not plan.is_file():
            raise ValueError("找不到这一讲。可以用上一讲返回的课程编号再试。")
        return classroom.read_json(plan)

    @server.list_tools()
    async def list_tools():
        return [
            types.Tool(
                name="get_lesson_context",
                description="读取上一讲的章节、字幕和指定一幕结束时的白板动作及坐标。续讲前调用，沿用这张画，只添加新的讲解动作。",
                inputSchema={
                    "type": "object",
                    "properties": {"lesson_id": LESSON_ID, **CHECKPOINT_PROPERTIES},
                    "required": ["lesson_id"],
                    "additionalProperties": False,
                },
                annotations=types.ToolAnnotations(readOnlyHint=True, openWorldHint=False),
            ),
            types.Tool(
                name="publish_lesson",
                description=(
                    "把当前对话编排的中文分镜生成可播放的本地白板漫画。成功后在聊天中提供返回的 "
                    "playback_path（Markdown 绝对文件路径），保留 lesson_id 供用户追问。"
                    "跟进上一讲时传入 previous_lesson_id，使用 get_lesson_context 确定 chapter 和 beat，"
                    "只写续讲需要的新分镜。课长由内容决定，逐步讲清复杂过程。\n" + web_article.GUIDE + "\n" + guide
                ),
                inputSchema={
                    "type": "object",
                    "properties": {
                        "lesson": lesson_schema,
                        "article": web_article.ARTICLE,
                        "series_lesson_id": LESSON_ID,
                        "topic_number": {"type": "integer", "minimum": 1, "description": "系列目录中的课题序号，从 1 开始。"},
                        "previous_lesson_id": LESSON_ID,
                        **CHECKPOINT_PROPERTIES,
                    },
                    "required": ["lesson"],
                    "additionalProperties": False,
                },
                annotations=types.ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False),
            ),
        ]

    def get_lesson_context(lesson_id, chapter=None, beat=None):
        plan = read_lesson(lesson_id)
        chapter, beat, opening = checkpoint(plan, chapter, beat)
        return {
            "lesson_id": lesson_id,
            "title": plan["title"],
            **article_context(plan),
            "chapter": chapter,
            "beat": beat,
            "outline": [
                {
                    "title": entry["title"],
                    "captions": [scene["caption"] for scene in entry["beats"]],
                }
                for entry in plan["chapters"]
            ],
            "opening": opening,
        }

    def article_context(plan):
        if "article" not in plan:
            return {}
        article = plan["article"]
        return {"article": article, "article_progress": web_article.progress(comics, article)}

    def result(lesson_id, lesson):
        return {
            "lesson_id": lesson_id, "title": lesson["title"],
            "playback_path": (comics / lesson_id / "index.html").as_posix(),
            "duration_seconds": lesson["duration"],
            "chapters": [entry["title"] for entry in lesson["chapters"]],
            **({"previous": lesson["previous"]} if "previous" in lesson else {}),
            **article_context(lesson),
        }

    def publish_lesson(lesson, previous_lesson_id=None, chapter=None, beat=None,
                       article=None, series_lesson_id=None, topic_number=None):
        if sum(value is not None for value in (previous_lesson_id, article, series_lesson_id)) > 1:
            raise ValueError("请选择新文章、系列课题或当前一幕的补讲。")
        if (series_lesson_id is None) != (topic_number is None):
            raise ValueError("继续系列时需要课程编号和课题序号。")
        if previous_lesson_id is None and (chapter is not None or beat is not None):
            raise ValueError("指定承接的位置时，需要提供上一讲的课程编号。")
        lesson_id = uuid.uuid4().hex
        if article is not None:
            web_article.validate(article)
            lesson["article"] = {**article, "series_id": lesson_id, "topic_number": 1}
        if series_lesson_id:
            parent = read_lesson(series_lesson_id).get("article")
            if not parent or not 1 <= topic_number <= len(parent["topics"]):
                raise ValueError("这门课没有对应的网页课题。")
            series = parent["series_id"]
            lesson_id = web_article.topic_id(series, topic_number)
            if (comics / lesson_id / "lesson.json").is_file():
                web_article.link_published_topic(comics, series, topic_number)
                return result(lesson_id, read_lesson(lesson_id))
            lesson["article"] = {**parent, "topic_number": topic_number}
        classroom.validate(lesson)
        if previous_lesson_id:
            previous = read_lesson(previous_lesson_id)
            if "article" in previous:
                lesson["article"] = previous["article"]
            chapter, beat, opening = checkpoint(previous, chapter, beat)
            lesson["opening"] = opening
            lesson["previous"] = {"lesson_id": previous_lesson_id, "chapter": chapter, "beat": beat}

        classroom.build_timeline(lesson)
        html = classroom.standalone_page(lesson, lesson_id=lesson_id)
        comics.mkdir(parents=True, exist_ok=True)
        target = comics / lesson_id
        with tempfile.TemporaryDirectory(prefix=".draft-", dir=comics) as draft:
            draft_path = Path(draft)
            (draft_path / "lesson.json").write_text(json.dumps(lesson, ensure_ascii=False), encoding="utf-8")
            (draft_path / "index.html").write_text(html, encoding="utf-8")
            if article is not None:
                web_article.prepare_topic_links(draft_path, len(article["topics"]))
            try:
                draft_path.rename(target)
            except OSError:
                if not series_lesson_id or not (target / "lesson.json").is_file():
                    raise
                lesson = read_lesson(lesson_id)
        if series_lesson_id:
            web_article.link_published_topic(comics, series, topic_number)
        return result(lesson_id, lesson)

    @server.call_tool()
    async def call_tool(name, arguments):
        if name == "get_lesson_context":
            return get_lesson_context(**arguments)
        if name == "publish_lesson":
            return publish_lesson(**arguments)
        raise ValueError(f"未知工具：{name}")

    return server


async def main(classroom_root):
    sys.path.insert(0, str(classroom_root.resolve()))
    classroom = importlib.import_module("server")
    server = create_server(classroom)
    async with stdio_server() as (incoming, outgoing):
        await server.run(incoming, outgoing, server.create_initialization_options())


if __name__ == "__main__":
    asyncio.run(main(Path(sys.argv[1])))
