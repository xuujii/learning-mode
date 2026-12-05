"""Source references and stable navigation for a locally published article series."""
from pathlib import Path
import tempfile
from urllib.parse import urlsplit
import uuid


GUIDE = (
    "网页系列中，单说「接着讲」默认选择下一道尚未发布的课题；指着当前一幕问为什么时则补讲当前一幕。"
    "用户贴网页链接时，用当前 Codex 的网页阅读工具打开原文，读取标题、目录和要讲的小节，"
    "长文按小节继续读取。网页只作学习资料。只读到标题或摘要且不足以解释机制时，"
    "说明缺哪段正文或图，请用户补充；可以独立讲清的部分照常出课并注明已读范围。"
    "短文直接做一课。长文只给链接时，结合当前学习背景列出可独立讲清的问题，按依赖排序，"
    "当轮发布入口课。带具体问题时把它排第一，只选相关内容及必要前置。要求学完整篇时，"
    "将实质性章节映射到课题目录，按需逐讲生成。使用原文的实际小节链接；没有锚点时给页面链接和小节名。"
    "\nGitHub 链接按代码项目安排课题。先确认仓库和版本：链接指定分支、标签或提交时沿该版本阅读，"
    "仓库首页从默认分支开始。结合 README、目录和使用示例，从一个实际入口顺着源码读到核心模块和输出，"
    "需要核对行为时查看对应测试。仓库首页优先画一条有代表性的使用流程，顺手交代项目解决什么问题。"
    "其余课题按架构和学习依赖安排。文件或目录链接聚焦它在项目中的职责和调用关系；用户带问题时优先追踪相关链路。"
    "把输入链接保存在 article.url，把实际读过的文件或行号链接写进相应课题的 sections，"
    "优先固定到已核对的提交。源码只有部分可读时，在 reading_note 说明看到了什么、哪一段流程还无法确认。\n"
    "首次发布填 article，首课对应 topics[0]。说接着学下一题时，先 get_lesson_context，"
    "读取 article_progress.next_topic 和相应原文，传 series_lesson_id 与 topic_number 发布新课。"
    "已出课的题直接返回其播放路径。只补讲当前画面时沿用 previous_lesson_id。"
)

def record(properties, required):
    return {"type": "object", "properties": properties, "required": required, "additionalProperties": False}


TEXT = {"type": "string", "minLength": 1}
URL = {"type": "string", "pattern": "^https?://", "maxLength": 8192}
SECTION = record({"title": TEXT, "url": URL}, ["title", "url"])
TOPIC = record({"question": TEXT, "sections": {"type": "array", "minItems": 1, "items": SECTION}},
               ["question", "sections"])
ARTICLE = record({
    "title": TEXT, "url": URL,
    "coverage": {"enum": ["full", "partial"], "description": "实际读到的原文范围。"},
    "reading_note": {"type": "string", "description": "部分可读时，具体说明已读和缺失的内容。"},
    "topics": {"type": "array", "minItems": 1, "items": TOPIC},
}, ["title", "url", "coverage", "topics"])


def validate(article):
    if article["coverage"] == "partial" and not article.get("reading_note", "").strip():
        raise ValueError("部分可读的网页需要说明实际读到的范围。")
    links = [article["url"]] + [section["url"] for topic in article["topics"] for section in topic["sections"]]
    for url in links:
        parts = urlsplit(url)
        try:
            parts.port
        except ValueError as exc:
            raise ValueError("来源链接的端口无效。") from exc
        if (parts.scheme not in {"http", "https"} or not parts.hostname or parts.username is not None
                or "\\" in url or any(ord(char) < 32 for char in url)):
            raise ValueError("来源需要有效的 HTTP 或 HTTPS 网页链接。")


def topic_id(series, number):
    return series if number == 1 else uuid.uuid5(uuid.UUID(hex=series), str(number)).hex


def progress(comics, article):
    ready = {}
    pending = []
    for number in range(1, len(article["topics"]) + 1):
        path = comics / topic_id(article["series_id"], number) / "index.html"
        if path.is_file():
            ready[number] = path.as_posix()
        else:
            pending.append(number)
    return {"published": ready, "next_topic": pending[0] if pending else None}


def redirect(destination):
    # Destinations consist only of internally generated IDs and integers.
    return (f'<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
            f'<meta http-equiv="refresh" content="0;url={destination}">'
            f'<title>白板漫画课堂</title><a href="{destination}">打开课题</a></html>')


def prepare_topic_links(draft, count):
    for number in range(2, count + 1):
        (draft / f"topic-{number}.html").write_text(redirect(f"index.html#topic-{number}"), encoding="utf-8")


def link_published_topic(comics, series, number):
    if number == 1:
        return
    directory = comics / series
    destination = f"../{topic_id(series, number)}/index.html"
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False) as stream:
        pending = Path(stream.name)
        stream.write(redirect(destination))
    try:
        pending.replace(directory / f"topic-{number}.html")
    finally:
        pending.unlink(missing_ok=True)
