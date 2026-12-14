"""Export the actual player at deterministic timestamps, independent of render speed."""
import base64
import math
import shutil
import subprocess
import tempfile
from pathlib import Path

FPS = 20
RENDERER = r"""() => {
  playing = false;
  $("#start").hidden = true;
  const out = document.createElement("canvas");
  out.width = 1920; out.height = 1080;
  const ctx = out.getContext("2d", {alpha:false});
  function size(scale) {
    canvas.width=900*scale; canvas.height=520*scale;
    pen.setTransform(scale,0,0,scale,0,0);
  }
  window.mapImage = sheet => {
    size(3); clearBoard(); paintKnowledge(-1,sheet);
    return canvas.toDataURL("image/png").split(",")[1];
  };
  let lastKey;
  const pages=lessonPages(lesson);
  window.batch = ([start,count,fps]) => {
    if (canvas.width!==1800) size(2);
    const frames=[];
    for(let n=start;n<start+count;n++) {
      time=Math.min(n/fps,lesson.duration);
      const page=pages.findLast(p=>p.beats[0].start<=time+.002) || pages[0];
      const beat=page.beats.findLast(b=>b.start<=time+.002) || page.beats[0];
      const elapsed=time-beat.start;
      const ended=time>=lesson.duration-.015;
      const sheet=Math.floor((n/fps-lesson.duration)/3);
      const stop=Math.max(...Array.from(actionClock(beat).values(),t=>t.start+t.duration));
      const key=ended ? "end"+sheet : elapsed<(beat.map_seconds||0) ? "intro"+beat.start :
        elapsed>=stop+.6 ? "still"+beat.start : n;
      if (lastKey===key) {frames.push(null);continue;}
      lastKey=key;
      let caption;
      if(ended && sheet>=0) {
        clearBoard(); paintKnowledge(-1,Math.min(sheet,pagesOfMap()-1));
        caption="回顾  ·  "+lesson.title;
      } else {
        draw();
        caption=$("#caption").textContent;
      }
      ctx.fillStyle=paper; ctx.fillRect(0,0,1920,1080);
      ctx.drawImage(canvas,120,0,1680,971);
      ctx.fillStyle="#202e27"; ctx.fillRect(0,971,1920,109);
      ctx.textBaseline="middle"; ctx.textAlign="center"; ctx.fillStyle="#fffaf0";
      ctx.font='600 42px "Microsoft YaHei",sans-serif';
      ctx.fillText(caption,960,1025,1810);
      frames.push(out.toDataURL("image/jpeg",.94).split(",")[1]);
    }
    return frames;
  };
  return {duration:lesson.duration, sheets:pagesOfMap(), review:auditLayout(lesson)};
}"""


def encode(page, ffmpeg, audio, dest, seconds):
    cmd = [str(ffmpeg), "-hide_banner", "-loglevel", "error", "-y",
           "-f", "image2pipe", "-framerate", str(FPS), "-c:v", "mjpeg", "-i", "pipe:0"]
    if audio.is_file():
        cmd += ["-i", str(audio), "-c:a", "aac", "-b:a", "112k", "-af", "apad", "-shortest"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", str(dest)]
    count = math.ceil(seconds * FPS)
    with tempfile.TemporaryFile() as log, subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=log) as proc:
        try:
            for n in range(0, count, 8):
                for data in page.evaluate("a => batch(a)", [n, min(8, count-n), FPS]):
                    if data:
                        frame = base64.b64decode(data)
                    proc.stdin.write(frame)
            proc.stdin.close()
            if proc.wait(timeout=90):
                raise BrokenPipeError
        except BrokenPipeError:
            log.seek(0)
            raise RuntimeError("视频编码失败 " + log.read(250).decode(errors="replace")) from None
        finally:
            if proc.poll() is None:
                proc.kill()


def export(player, browser_path, library):
    from playwright.sync_api import sync_playwright
    target = player.parent
    ffmpeg = shutil.which("ffmpeg") or library / ".tools" / "ffmpeg.exe"
    video = target / "lesson.mp4"
    maps = []
    with sync_playwright() as pw, tempfile.TemporaryDirectory(dir=target) as temp:
        browser = pw.chromium.launch(executable_path=str(browser_path) if browser_path else None)
        try:
            page = browser.new_page(viewport={"width":1920,"height":1200})
            page.goto(player.resolve().as_uri())
            page.evaluate("document.fonts.ready.then(()=>true)")
            meta = page.evaluate(RENDERER)
            result = {"layout_review":{"status":"checked",**meta["review"]}, "map_paths":maps}
            for i in range(meta["sheets"]):
                name = f"map-{i+1}.png"
                tmp = Path(temp) / name
                tmp.write_bytes(base64.b64decode(page.evaluate("i=>mapImage(i)", i)))
                tmp.replace(target / name)
                maps.append((target / name).as_posix())
            if not Path(ffmpeg).is_file():
                result["export_error"] = "未找到 FFmpeg，仍可使用互动播放器。"
            else:
                seconds = meta["duration"] + meta["sheets"] * 3
                try:
                    if not video.exists() or video.stat().st_mtime < player.stat().st_mtime:
                        tmp = Path(temp) / video.name
                        encode(page, ffmpeg, target / "narration.wav", tmp, seconds)
                        tmp.replace(video)
                    result.update(video_path=video.as_posix(), video_seconds=seconds)
                except Exception as exc:
                    result["export_error"] = str(exc)[:300]
            return result
        finally:
            browser.close()
