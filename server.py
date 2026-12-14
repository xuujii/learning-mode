"""Local desktop classroom. Start with 启动漫画课堂.cmd."""
import argparse
import contextlib
import html
from hashlib import sha256
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
import wave
import webbrowser

import voice

ROOT = Path(__file__).resolve().parent
LIBRARY = ROOT / "lessons"
STATIC = ROOT / "ui"
TOKEN = secrets.token_hex(24)
JOBS = {}
LOCK = threading.Lock()
VOICE_LOCK = threading.Lock()
COURSE_ID = r"gpu|[a-f0-9]{32}"


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def course_file(lesson_id):
    if not re.fullmatch(COURSE_ID, lesson_id):
        raise ValueError("课程编号无效。")
    comic = LIBRARY / "comics" / lesson_id / "lesson.json"
    return comic if comic.is_file() else LIBRARY / f"{lesson_id}.json"


def course_entries():
    comic_plans = (LIBRARY / "comics").glob("*/lesson.json")
    course_ids = {path.parent.name for path in comic_plans if re.fullmatch(COURSE_ID, path.parent.name)}
    course_ids.update(path.stem for path in LIBRARY.glob("*.json") if re.fullmatch(COURSE_ID, path.stem))
    entries = [(course_id, course_file(course_id)) for course_id in course_ids]
    return sorted(entries, key=lambda entry: entry[1].stat().st_mtime, reverse=True)


def speech_sections(beat):
    text = beat.get("narration") or beat["caption"]
    starts = {0: ""}
    for action in beat["actions"]:
        cue = action.get("cue", "")
        identity = action.get("object_id", "")
        if not isinstance(identity, str) or (identity and action["kind"] not in {"tile", "travel", "bar"}):
            raise ValueError("物件标识用于 tile、travel 或 bar。")
        if not cue:
            continue
        if not isinstance(cue, str) or text.count(cue) != 1:
            raise ValueError("动作短句必须在当幕旁白中恰好出现一次。")
        starts[text.index(cue)] = cue
    for boundary in re.finditer(r"[。！？!?；]\s*(?=\S)", text):
        if not any(text.index(cue) < boundary.end() < text.index(cue) + len(cue)
                   for cue in starts.values() if cue):
            starts.setdefault(boundary.end(), "")
    offsets = sorted(starts)
    return [(starts[i], text[i:j]) for i, j in zip(offsets, offsets[1:] + [len(text)])]


def validate(plan):
    if type(plan.get("focus_chapters", False)) is not bool:
        raise ValueError("章节分板选项需要是布尔值。")
    chapters = plan["chapters"]
    if not chapters:
        raise ValueError("课程至少需要一个章节。")
    for chapter in chapters:
        if bool(chapter.get("prediction", "").strip()) != bool(chapter.get("reason", "").strip()):
            raise ValueError("预测问题和答案需要同时填写。")
        if not chapter["beats"]:
            raise ValueError("每个章节至少需要一个画面。")
        for beat in chapter["beats"]:
            if not 1 <= len(beat["caption"].strip()) <= 54:
                raise ValueError("每屏字幕需要 1 到 54 个字符。")
            hold_seconds = beat.get("hold_seconds", 0)
            if type(hold_seconds) is not int or hold_seconds < 0:
                raise ValueError("额外停留秒数需要是非负整数。")
            speech_sections(beat)
            x, y, zoom = beat["camera"]
            if not (0 <= x <= 900 and 0 <= y <= 520 and 100 <= zoom <= 180):
                raise ValueError("镜头位置或倍率超出范围。")
            if not 1 <= len(beat["actions"]) <= 24:
                raise ValueError("绘画动作数量超出范围。")
            for action in beat["actions"]:
                if action["kind"] not in {"stroke", "label", "bubble", "character", "chip", "stack", "tile", "arrow", "box", "travel", "bar", "ring", "scissors", "cart", "hourglass", "document", "crate", "dial", "gpu", "ram", "rack", "switch", "packet", "matrix", "scientist", "puzzled", "queue", "clock"}:
                    raise ValueError("绘画动作类型无效。")
                if action["color"] not in {"ink", "red", "blue"}:
                    raise ValueError("绘画颜色无效。")
                points = action["points"]
                if action["kind"] == "bar" and (len(points) != 2 or any(
                        len(p) != 2 or p[1] != action["y"] for p in points)):
                    raise ValueError("数量条需要两个与原点等高的水平端点。")
                if action["kind"] in {"stroke", "travel"} and not 2 <= len(points) <= 90:
                    raise ValueError("笔画点数超出范围。")
                coordinates = [[action["x"], action["y"]], [action["toX"], action["toY"]], *points]
                if any(len(p) != 2 or not (0 <= p[0] <= 900 and 0 <= p[1] <= 520) for p in coordinates):
                    raise ValueError("绘画坐标超出白板范围。")
    quiz = plan["quiz"]
    if not 1 <= quiz.get("review_chapter",1) <= len(chapters):
        raise ValueError("复习章节不存在。")
    if not 2 <= len(quiz["options"]) <= 3 or not 0 <= quiz["answer"] < len(quiz["options"]):
        raise ValueError("练习选项无效。")


def render(plan, lesson_id, *, auto_voice=False):
    """Build and save a classroom lesson."""
    validate(plan)
    build_timeline(plan)
    if auto_voice:
        _, track, status = prepare_narration(plan)
        plan["voice_status"] = status
        if track:
            plan["voice_track"] = track
    LIBRARY.mkdir(exist_ok=True)
    target = LIBRARY / f"{lesson_id}.json"
    partial = target.with_suffix(".pending")
    partial.write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
    partial.replace(target)


def build_timeline(plan):
    """Reserve time for the drawing and each caption."""
    weights = {"travel": 1.5, "bar": 1.15, "character": .55, "ring": .45}
    elapsed = 0.0
    for chapter in plan["chapters"]:
        chapter["start"] = elapsed
        for i, beat in enumerate(chapter["beats"]):
            beat["start"] = elapsed
            beat["map_seconds"] = 1.8 if not i and len(plan["chapters"]) > 1 else 0
            beat["reveal"] = max(.85, sum(weights.get(action["kind"], .24) for action in beat["actions"]))
            reading_time = max(2.0, len(beat["caption"].strip()) / 7.5)
            beat["duration"] = round(beat["map_seconds"] + beat["reveal"] + reading_time + beat.get("hold_seconds", 0), 2)
            elapsed = round(elapsed + beat["duration"], 2)
    plan.update(duration=elapsed, continuous=True, paged=True)


def voices():
    return [{"id": voice.VOICE_ID, "label": voice.LABEL, "ready": voice.available()}]


def clip_file(text):
    signature = [1, voice.MODEL, voice.VOICE_ID, voice.RATE, voice.spoken(text)]
    key = sha256(json.dumps(signature, ensure_ascii=False).encode()).hexdigest()
    return LIBRARY / "voice-cache" / "clips" / (key + ".pcm")


def voice_usage(plan):
    lines = [text for ch in plan["chapters"] for beat in ch["beats"] for _, text in speech_sections(beat)]
    missing = {clip_file(text): voice.spoken(text) for text in lines if not clip_file(text).is_file()}
    chars = sum(2 if "\u3400" <= c <= "\u9fff" else 1 for line in missing.values() for c in line)
    return {"segments": len(lines), "uncached_segments": len(missing), "estimated_billable_chars": chars}


def cached_clip(text, session):
    path = clip_file(text)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file():
        pcm = path.read_bytes()
        if pcm and len(pcm) % 2 == 0:
            return pcm
    pcm, = voice.record([text], session=session)
    temporary = path.with_suffix(f".{uuid.uuid4().hex}.part")
    try:
        temporary.write_bytes(pcm)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return pcm


def voice_asset(plan=None):
    rate = voice.RATE
    beats = [beat for chapter in plan["chapters"] for beat in chapter["beats"]] if plan else []
    lines = [beat.get("narration") or beat["caption"] for beat in beats] or [voice.SAMPLE]
    spans = [[beat["duration"], beat.get("reveal", 0)] for beat in beats]
    holds = [beat.get("hold_seconds", 0) for beat in beats]
    sections = [speech_sections(b) for b in beats] or [[("", voice.SAMPLE)]]
    leads = [beat.get("map_seconds", 0) for beat in beats]
    cache_inputs = [6, voice.MODEL, voice.VOICE_ID, voice.RATE, [voice.spoken(t) for t in lines], spans, leads]
    if any(cue for group in sections for cue, _ in group):
        cache_inputs.append(sections)
    if any(holds):
        cache_inputs.append(holds)
    digest = sha256(json.dumps(cache_inputs, ensure_ascii=False).encode("utf-8")).hexdigest()
    cache = LIBRARY / "voice-cache"
    audio = cache / f"{digest}.wav"
    manifest = audio.with_suffix(".json")
    with VOICE_LOCK:
        if audio.exists() and manifest.exists():
            return audio, read_json(manifest)
        cache.mkdir(parents=True, exist_ok=True)
        session = uuid.uuid4().hex
        timings = []
        elapsed = 0
        partial = cache / f".{uuid.uuid4().hex}.part"
        metadata = partial.with_suffix(".json")
        try:
            with wave.open(str(partial), "wb") as output:
                output.setparams((1, 2, rate, 0, "NONE", "not compressed"))
                for index, group in enumerate(sections):
                    pcm = bytearray()
                    anchors = {}
                    head = round((.16 + (leads[index] if leads else 0)) * rate)
                    for cue, text in group:
                        if cue:
                            anchors[cue] = (head + len(pcm) // 2) / rate
                        pcm.extend(cached_clip(text, session))
                    speech = len(pcm) // 2
                    tail = round(.3 * rate)
                    base = round(spans[index][0] * rate) if spans else 0
                    hold = holds[index] * rate if holds else 0
                    length = max(head + speech + tail + hold, base)
                    timings.append({"start": elapsed / rate, "duration": length / rate})
                    timings[-1].update(anchors=anchors, speechEnd=(head + speech) / rate)
                    output.writeframes(bytes(head * 2))
                    output.writeframes(pcm)
                    output.writeframes(bytes((length - head - speech) * 2))
                    elapsed += length
            partial.replace(audio)
            result = {"url": f"/voice/{audio.name}", "timings": timings, "duration": elapsed / rate}
            metadata.write_text(json.dumps(result), encoding="utf-8")
            metadata.replace(manifest)
        finally:
            partial.unlink(missing_ok=True)
            metadata.unlink(missing_ok=True)
        return audio, result


def prepare_narration(plan):
    if not voice.available():
        return None, None, {"status": "setup_required", "message": "请在本机课堂配置团子 3.0。"}
    try:
        usage = voice_usage(plan)
        audio, track = voice_asset(plan)
    except RuntimeError as exc:
        return None, None, {"status": "failed", "message": str(exc)}
    except (OSError, ValueError):
        return None, None, {"status": "failed", "message": "团子 3.0 暂时无法生成配音，请检查网络和本机存储。"}
    return audio, {**track, "label": voice.LABEL, "id": voice.VOICE_ID}, {"status": "ready", "label": voice.LABEL, **usage}


def standalone_page(plan, *, soundtrack=None, lesson_id=None):
    """Bundle the shared player and optional timed audio for offline viewing."""
    page = (STATIC / "index.html").read_text(encoding="utf-8")
    css = (STATIC / "style.css").read_text(encoding="utf-8")
    js = (STATIC / "app.js").read_text(encoding="utf-8")
    lesson = json.dumps(plan, ensure_ascii=False).replace("<", "\\u003c")
    page = page.replace('<link rel="stylesheet" href="/style.css">', f"<style>{css}</style>")
    page = page.replace('<script src="/app.js" defer></script>', "")
    payload = f"window.offlineLesson={lesson};"
    if lesson_id is not None:
        if not re.fullmatch(COURSE_ID, lesson_id):
            raise ValueError("课程编号无效。")
        payload += f"window.offlineLessonId={json.dumps(lesson_id)};"
    if soundtrack is not None:
        track = json.dumps(soundtrack, ensure_ascii=False).replace("<", "\\u003c")
        payload += f"\nwindow.offlineTrack={track};"
    return page.replace("</body>", f"<script>{payload}\n{js}</script>\n</body>")


def export_demo():
    plan = read_json(LIBRARY / "gpu.json")
    (ROOT / "GPU样课.html").write_text(standalone_page(plan, lesson_id="gpu"), encoding="utf-8")


def browser_path():
    browser = next((path for name in ("chrome", "chromium", "chromium-browser", "msedge")
                    if (path := shutil.which(name))), None)
    if not browser:
        candidates = [Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")]
        if os.name == "nt":
            # MCP clients may supply a minimal environment without ProgramFiles.
            import winreg
            for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
                for name in ("chrome.exe", "msedge.exe"):
                    try:
                        key = rf"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{name}"
                        with winreg.OpenKey(hive, key) as handle:
                            candidates.append(Path(winreg.QueryValueEx(handle, "")[0].strip('"')))
                    except OSError:
                        continue
        for env in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
            if os.environ.get(env):
                base = Path(os.environ[env])
                candidates.extend([base / "Google/Chrome/Application/chrome.exe",
                                   base / "Microsoft/Edge/Application/msedge.exe"])
        browser = next((p for p in candidates if p.is_file()), None)
    return browser


def export_media(player):
    try:
        from movie import export
        return export(player, browser_path(), LIBRARY)
    except Exception as exc:
        return {"layout_review":check_player_layout(player),"export_error":str(exc)[:300]}


def check_player_layout(player):
    browser = browser_path()
    if not browser:
        return {"status": "unavailable", "reason": "未发现 Chrome、Chromium 或 Edge"}
    try:
        with tempfile.TemporaryDirectory(prefix="class-layout-", ignore_cleanup_errors=True) as profile:
            dump = Path(profile) / "page.html"
            command = [str(browser), "--headless", "--disable-gpu", "--no-first-run",
                       "--disable-extensions", "--disable-background-networking",
                       f"--user-data-dir={profile}", "--dump-dom", player.resolve().as_uri() + "#layout-check"]
            with dump.open("wb") as output, subprocess.Popen(command, stdout=output, stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as process:
                try:
                    deadline = time.monotonic() + 15
                    while time.monotonic() < deadline:
                        done = process.poll() is not None
                        # Chromium on Windows may linger after emitting the complete DOM.
                        match = re.search(rb'<pre id="layout-report">(.*?)</pre>', dump.read_bytes(), re.S)
                        if match:
                            return {"status": "checked", **json.loads(html.unescape(match[1].decode("utf-8")))}
                        if done:
                            break
                        time.sleep(.15)
                finally:
                    if process.poll() is None:
                        process.kill()
    except (OSError, subprocess.TimeoutExpired, ValueError):
        pass
    return {"status": "unavailable", "reason": "浏览器未返回分镜检查结果"}


def draft(topic):
    executable = shutil.which("codex.cmd") or shutil.which("codex")
    if not executable:
        raise RuntimeError("需要在本机安装并登录 Codex 后才能生成新课。")
    prompt = (ROOT / "生成说明.txt").read_text(encoding="utf-8") + "\n主题数据：" + json.dumps(topic, ensure_ascii=False)
    with tempfile.TemporaryDirectory(prefix="class-draft-") as temp:
        result_path = Path(temp) / "plan.json"
        schema_path = Path(temp) / "lesson.schema.json"
        schema = read_json(ROOT / "lesson.schema.json")
        schema["required"].append("focus_chapters")
        schema["properties"]["quiz"]["required"].append("review_chapter")
        chapter_schema = schema["properties"]["chapters"]["items"]
        beat_schema = chapter_schema["properties"]["beats"]["items"]
        # Structured Outputs requires a value for every property; zero uses the automatic pace.
        chapter_schema["required"].extend(["takeaway", "prediction", "reason"])
        beat_schema["required"].extend(["hold_seconds", "new_page", "page_title", "narration"])
        beat_schema["properties"]["actions"]["items"]["required"].extend(["cue", "object_id"])
        schema_path.write_text(json.dumps(schema, ensure_ascii=False), encoding="utf-8")
        command = [executable, "-a", "never", "exec", "--ephemeral", "--ignore-user-config",
                   "--skip-git-repo-check", "--sandbox", "read-only", "--cd", temp, "--color", "never",
                   "--output-schema", str(schema_path), "-o", str(result_path), "-"]
        result = subprocess.run(command, input=prompt, encoding="utf-8", errors="replace",
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=240,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if result.returncode or not result_path.exists():
            print(result.stderr[-3000:], flush=True)
            raise RuntimeError("Codex 未能返回课程。请检查本机登录状态和网络，然后重试。")
        return read_json(result_path)


def update(job_id, **fields):
    with LOCK:
        JOBS[job_id].update(fields)


def export_local(lesson_id, lesson):
    """Use the existing voice track only. No synthesis requests on export."""
    directory = LIBRARY / "exports" / lesson_id
    directory.mkdir(parents=True,exist_ok=True)
    track = lesson.get("voice_track")
    if track:
        audio = LIBRARY / "voice-cache" / Path(track["url"]).name
        if not audio.is_file():
            raise FileNotFoundError("课程音轨不可用")
        shutil.copyfile(audio, directory / "narration.wav")
        track = {**track, "url":"narration.wav"}
    player = directory / "index.html"
    player.write_text(standalone_page(lesson, soundtrack=track, lesson_id=lesson_id),encoding="utf-8")
    return export_media(player)


def media_files(lesson_id):
    folders = [LIBRARY / kind / lesson_id for kind in ("comics","exports")]
    return {p.name:p for folder in folders if folder.is_dir()
            for p in folder.iterdir() if re.fullmatch(r"lesson\.mp4|map-[1-9]\d*\.png",p.name) and p.is_file()}


def generate(topic, job_id):
    try:
        lesson = draft(topic)
        render(lesson, job_id, auto_voice=True)
        try:
            result = export_local(job_id,lesson)
            update(job_id,state="done",export_error=result.get("export_error"))
        except OSError:
            update(job_id,state="done",export_error="媒体导出失败，仍可播放互动课。")
    except subprocess.TimeoutExpired:
        update(job_id, state="error", message="生成课程超时，可以重试。")
    except Exception as exc:
        print(f"Course generation failed: {type(exc).__name__}: {exc}", flush=True)
        message = str(exc) if isinstance(exc, (ValueError, RuntimeError)) else "课程生成失败，请重试。"
        update(job_id, state="error", message=message)
    finally:
        (LIBRARY / f"{job_id}.pending").unlink(missing_ok=True)


class Classroom(BaseHTTPRequestHandler):
    def is_local(self):
        return self.headers.get("Host") == f"127.0.0.1:{self.server.server_port}"

    def send_bytes(self, content, content_type, status=HTTPStatus.OK):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        with contextlib.suppress(ConnectionError):
            self.wfile.write(content)

    def send_json(self, payload, status=HTTPStatus.OK):
        self.send_bytes(json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", status)

    def send_audio(self, file):
        size = file.stat().st_size
        start, end = 0, size - 1
        ranges = self.headers.get("Range")
        if ranges:
            bounds = re.fullmatch(r"bytes=(\d*)-(\d*)", ranges)
            if bounds and bounds[1]:
                start = int(bounds[1])
                end = min(end, int(bounds[2])) if bounds[2] else end
            elif bounds and bounds[2]:
                start = max(0, size - int(bounds[2]))
            else:
                start = size
            if not 0 <= start <= end < size:
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
        remaining = end - start + 1
        self.send_response(HTTPStatus.PARTIAL_CONTENT if ranges else HTTPStatus.OK)
        if ranges:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Type", "audio/wav")
        self.send_header("Content-Length", str(remaining))
        self.end_headers()
        with file.open("rb") as stream, contextlib.suppress(ConnectionError):
            stream.seek(start)
            while remaining:
                chunk = stream.read(min(remaining, 65536))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def do_GET(self):
        if not self.is_local():
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        path = self.path.split("?", 1)[0]
        files = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"), "/style.css": ("style.css", "text/css")}
        if path in files:
            filename, content_type = files[path]
            content = (STATIC / filename).read_bytes().replace(b"CLASSROOM_TOKEN", TOKEN.encode("ascii"))
            self.send_bytes(content, content_type + "; charset=utf-8")
            return
        if path == "/api/lessons":
            self.send_json([{"id": course_id, "title": read_json(path)["title"]}
                            for course_id, path in course_entries()])
            return
        if path == "/api/voices":
            self.send_json(voices())
            return
        recording = re.fullmatch(r"/voice/([a-f0-9]{64}\.wav)", path)
        if recording:
            file = LIBRARY / "voice-cache" / recording[1]
            if file.is_file():
                self.send_audio(file)
                return
        job = re.fullmatch(r"/api/jobs/([a-f0-9]{32})", path)
        if job:
            with LOCK:
                state = JOBS.get(job[1], {}).copy()
            saved = (LIBRARY / f"{job[1]}.json").exists()
            self.send_json(state or {"state": "done" if saved else "missing"})
            return
        comic = re.fullmatch(r"/([a-f0-9]{32})/(index\.html|topic-[1-9][0-9]*\.html)", path)
        if comic:
            file = LIBRARY / "comics" / comic[1] / comic[2]
            if file.is_file():
                self.send_bytes(file.read_bytes(), "text/html; charset=utf-8")
                return
        narration = re.fullmatch(r"/([a-f0-9]{32})/narration\.wav", path)
        if narration:
            file = LIBRARY / "comics" / narration[1] / "narration.wav"
            if file.is_file():
                self.send_audio(file)
                return
        media = re.fullmatch(r"/media/([a-f0-9]{32})/(lesson\.mp4|map-[1-9]\d*\.png)",path)
        if media:
            file = media_files(media[1]).get(media[2])
            if file:
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type","video/mp4" if file.suffix==".mp4" else "image/png")
                self.send_header("Content-Length",str(file.stat().st_size))
                self.end_headers()
                with file.open("rb") as source, contextlib.suppress(ConnectionError):
                    shutil.copyfileobj(source,self.wfile)
                return
        asset = re.fullmatch(rf"/lessons/({COURSE_ID})\.json", path)
        if asset:
            file = course_file(asset[1])
            if file.is_file():
                self.send_json({**read_json(file),"media_files":sorted(media_files(asset[1]))})
                return
        self.send_error(HTTPStatus.NOT_FOUND)

    def do_POST(self):
        if not self.is_local() or self.headers.get("X-Classroom-Token") != TOKEN:
            self.send_error(HTTPStatus.FORBIDDEN)
            return
        if self.path == "/api/voice":
            self.create_voice()
            return
        if self.path == "/api/voice-settings":
            self.configure_voice()
            return
        if self.path != "/api/jobs":
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        try:
            length = int(self.headers["Content-Length"])
            if not 0 < length <= 4096:
                raise ValueError
            data = json.loads(self.rfile.read(length))
            topic = data["topic"].strip()
            if not 2 <= len(topic) <= 360:
                raise ValueError
        except (KeyError, ValueError, TypeError, AttributeError):
            self.send_json({"message": "请输入 2 到 360 字的学习主题。"}, HTTPStatus.BAD_REQUEST)
            return
        with LOCK:
            if any(job["state"] == "drafting" for job in JOBS.values()):
                self.send_json({"message": "已有一堂课在制作，请稍后再试。"}, HTTPStatus.CONFLICT)
                return
            job_id = uuid.uuid4().hex
            JOBS[job_id] = {"state": "drafting"}
        if isinstance(data.get("style"), str) and data["style"] != "自动选择讲法":
            topic = {"主题":topic, "讲法":data["style"][:30]}
            if isinstance(data.get("known"), list):
                topic["用户已掌握"] = [t[:80] for t in data["known"][:15] if isinstance(t,str)]
        threading.Thread(target=generate, args=(topic, job_id), daemon=True).start()
        self.send_json({"id": job_id}, HTTPStatus.ACCEPTED)

    def create_voice(self):
        try:
            length = int(self.headers["Content-Length"])
            if not 0 < length <= 1024:
                raise ValueError
            data = json.loads(self.rfile.read(length))
            key = data["voice"]
            lesson_id = data.get("lesson")
            if key != voice.VOICE_ID or (lesson_id is not None and not re.fullmatch(COURSE_ID, lesson_id)):
                raise ValueError
            plan = read_json(course_file(lesson_id)) if lesson_id else None
        except (KeyError, ValueError, TypeError, AttributeError, FileNotFoundError):
            self.send_json({"message": "找不到这个语音包或课程。"}, HTTPStatus.BAD_REQUEST)
            return
        try:
            _, track = voice_asset(plan)
        except RuntimeError as exc:
            self.send_json({"message": str(exc)}, HTTPStatus.SERVICE_UNAVAILABLE)
            return
        except (OSError, ValueError, KeyError, TypeError) as exc:
            print(f"Doubao voice generation failed: {type(exc).__name__}", flush=True)
            self.send_json({"message": "团子 3.0 暂时无法生成配音，请检查网络后重试。"}, HTTPStatus.SERVICE_UNAVAILABLE)
            return
        self.send_json(track)

    def configure_voice(self):
        try:
            length = int(self.headers["Content-Length"])
            if not 0 < length <= 4096:
                raise ValueError
            voice.configure(json.loads(self.rfile.read(length))["apiKey"])
        except (KeyError, TypeError, ValueError):
            self.send_json({"message": "请输入火山引擎语音 API Key。"}, HTTPStatus.BAD_REQUEST)
            return
        except RuntimeError as exc:
            self.send_json({"message": str(exc)}, HTTPStatus.SERVICE_UNAVAILABLE)
            return
        except (OSError, subprocess.TimeoutExpired):
            self.send_json({"message": "暂时无法验证或保存语音密钥，请检查网络后重试。"},
                           HTTPStatus.SERVICE_UNAVAILABLE)
            return
        self.send_json(voices())


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--open", action="store_true")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--build-demo", action="store_true")
    parser.add_argument("--export-demo", action="store_true")
    args = parser.parse_args()
    if args.build_demo:
        render(read_json(ROOT / "gpu-demo.json"), "gpu")
        export_demo()
    elif args.export_demo:
        export_demo()
    else:
        with ThreadingHTTPServer(("127.0.0.1", args.port), Classroom) as server:
            url = f"http://127.0.0.1:{server.server_port}/"
            print(url, flush=True)
            if args.open:
                webbrowser.open(url)
            with contextlib.suppress(KeyboardInterrupt):
                server.serve_forever()
