"""Doubao Seed TTS 3.0 narration for the local classroom."""

from base64 import b64decode
from http import client
import json
import os
from pathlib import Path
import re
import tempfile
from time import monotonic
from uuid import uuid4

VOICE_ID = "multi_female_tuanzi_v3_uranus_bigtts"
LABEL = "团子 3.0"
MODEL = "doubao-seed-tts-3.0"
HOST = "voice.cn-beijing.volces.com"
PATH = f"/api/v3/text-to-speech/{VOICE_ID}/streaming"
RATE = 24000
SAMPLE = "第一趟，咱们跑到了显存。第二趟呢？你猜……看，到二级缓存就够了。"
_key_file = Path(__file__).resolve().parent / "lessons" / ".doubao-key.dpapi"
_session_key = ""


def _windows_secret(value, *, encrypt):
    import ctypes as c
    from ctypes.wintypes import DWORD

    class Blob(c.Structure):
        _fields_ = [("size", DWORD), ("data", c.c_void_p)]

    buffer = c.create_string_buffer(value)
    source = Blob(len(value), c.cast(buffer, c.c_void_p))
    result = Blob()
    crypt = c.WinDLL("crypt32")
    transform = crypt.CryptProtectData if encrypt else crypt.CryptUnprotectData
    # CRYPTPROTECT_UI_FORBIDDEN, with the default current-user scope.
    if not transform(c.byref(source), None, None, None, None, DWORD(1), c.byref(result)):
        raise RuntimeError("Windows 无法读写本机语音密钥。")
    try:
        return c.string_at(result.data, result.size)
    finally:
        c.WinDLL("kernel32").LocalFree(c.c_void_p(result.data))


def _api_key():
    override = os.environ.get("DOUBAO_VOICE_API_KEY", "").strip()
    if override or _session_key:
        return override or _session_key
    if os.name == "nt":
        try:
            return _windows_secret(_key_file.read_bytes(), encrypt=False).decode("ascii")
        except (OSError, ValueError, RuntimeError):
            pass
    return ""


def configure(key):
    global _session_key
    if not isinstance(key, str) or not re.fullmatch(r"[!-~]{1,512}", key.strip()):
        raise ValueError("请输入火山引擎语音控制台里的 API Key。")
    key = key.strip()
    record(["你好。"], api_key=key)
    if os.name != "nt":
        _session_key = key
        return
    sealed = _windows_secret(key.encode("ascii"), encrypt=True)
    _key_file.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=_key_file.parent,
                                     prefix=".doubao-", delete=False) as temporary:
        path = Path(temporary.name)
        try:
            temporary.write(sealed)
        except OSError:
            temporary.close()
            path.unlink(missing_ok=True)
            raise
    try:
        path.replace(_key_file)
    finally:
        path.unlink(missing_ok=True)


def available():
    return bool(_api_key())


def spoken(text):
    replacements = {"HBM": "高带宽显存", "L1": "一级缓存", "L2": "二级缓存"}
    return re.sub(r"(?<![A-Za-z0-9])(HBM|L1|L2)(?![A-Za-z0-9])",
                  lambda match: replacements[match[0]], text).replace("×", "乘")


def decode_audio(response):
    pcm = bytearray()
    deadline = monotonic() + 50
    for line in response:
        if monotonic() > deadline:
            raise RuntimeError("团子 3.0 合成超时，请重试。")
        if not line.strip():
            continue
        packet = json.loads(line)
        event = packet.get("event")
        if event == "audio":
            pcm.extend(b64decode(packet["audio"], validate=True))
        elif event == "error":
            raise RuntimeError("豆包语音拒绝了这次合成，请检查音色权限和服务额度。")
        elif event == "final":
            if (packet.get("is_final") is True
                    and packet.get("reason") == "TTS_STREAM_FINAL_REASON_CLOSED"
                    and pcm and len(pcm) % 2 == 0):
                return bytes(pcm)
            break
    raise RuntimeError("团子 3.0 返回的音频不完整，请重试。")


def record(texts, *, api_key=None, session=None):
    key = _api_key() if api_key is None else api_key
    if not key:
        raise RuntimeError("请先在课堂里配置火山引擎语音 API Key。")
    session = session or uuid4().hex
    clips = []
    try:
        for text in texts:
            payload = {
                "model_id": MODEL,
                "text": spoken(text),
                "language_code": "zh",
                "output_format": {"format": "pcm", "sample_rate": RATE},
                "voice_settings": {"instructions": [
                    "像朋友边画白板边讲解，语气轻松自然。提问后稍停，重点词用自然重音。"
                ]},
                "session_id": session,
            }
            # The final JSONL event may arrive before the HTTP stream is fully drained.
            # Use a fresh connection per clause while keeping the same speech session.
            connection = client.HTTPSConnection(HOST, timeout=25)
            try:
                connection.request("POST", PATH, json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                                   {"X-Api-Key": key, "Content-Type": "application/json",
                                    "X-Request-Id": str(uuid4()), "Connection": "close"})
                with connection.getresponse() as response:
                    if response.status in (401, 403):
                        raise RuntimeError("豆包语音鉴权失败，请检查 API Key 是否对应已开通的团子 3.0 服务。")
                    if response.status == 429:
                        raise RuntimeError("豆包语音暂时限流或额度不足，请检查控制台。")
                    if response.status != 200:
                        raise RuntimeError(f"豆包语音请求失败（HTTP {response.status}）。")
                    clips.append(decode_audio(response))
            finally:
                connection.close()
    except client.HTTPException as exc:
        raise RuntimeError("团子 3.0 的网络连接中断，请重试。") from exc
    return clips
