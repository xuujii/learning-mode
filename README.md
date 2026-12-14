# Learning Mode · 白板漫画课堂

在 Codex 里提出问题、粘贴文章或 GitHub 链接，可以生成一节可离线播放的中文白板漫画课。讲解时逐幕画出变化，片尾可以点开各页复习。暂停后点击「追问这一幕」，把带课程编号、章节和字幕的提示粘回 Codex，就能接着问。

## 2.0 更新

- 多章课程先展示知识图，讲解时标出当前章节。暂停追问可以保留移动到一半的物件，答错练习后可以回到相关章节。
- 短字幕与旁白分开编排，动作跟随语音片段。生成前可用 `estimate_narration` 估算缺少的语音片段，修改画面停留时间时可复用已缓存的旁白。
- 发布新课时可同时生成互动 HTML、高清知识图和 1080p MP4。详见[使用说明](使用说明.md)。

## 先看示例

在本目录用 Python 3.11 或更高版本运行下面的命令。示例「一块数据，两趟路」用两次访存讲清 GPU 缓存，生成过程使用 Python 标准库。

```sh
python server.py --build-demo
python server.py --open
```

第一条命令还会生成可直接用浏览器打开的 `GPU样课.html`。本机课堂与离线播放器支持全屏高清绘制、播放速度调整和章节跳转。

## 安装 Codex 插件

准备带有 `codex plugin` 命令的 Codex，在本目录执行：

```sh
python -m venv .venv
```

Windows PowerShell 用 `.\.venv\Scripts\Activate.ps1` 激活环境，macOS 或 Linux 用 `source .venv/bin/activate`。随后运行：

```sh
python -m pip install -r requirements.txt
python configure_plugin.py
codex plugin marketplace add ./codex-marketplace
codex plugin add whiteboard-classroom@whiteboard-local
```

在新的 Codex 对话中选择「白板漫画课堂」，例如输入「用漫画演示，一个 token 在专家之间怎么走？」。插件会提供本地播放器路径。网页和仓库内容由当前 Codex 会话读取。移动项目或更换 Python 环境后，请重新生成本机配置并刷新本地插件安装。

## 导出视频和知识图

安装上述 Python 依赖后，确保本机有 Chrome 或 Edge，也可运行 `python -m playwright install chromium`。将 FFmpeg 加入 PATH，并确认它支持 libx264。缺少视频导出依赖时仍可看互动课。导出过程直接使用本机浏览器绘制的画面，复用已有配音。

## 语音和数据

默认可以直接看字幕。需要团子 3.0 配音时，在本机课堂中配置已开通对应服务的火山引擎豆包语音 API Key，或在启动前设置 `DOUBAO_VOICE_API_KEY`。生成配音会将旁白发送给语音服务并按服务用量计费。课程、音频缓存及本机配置默认由 Git 忽略。

## 源码入口

| 文件 | 用途 |
| --- | --- |
| `codex-marketplace/whiteboard-classroom/mcp_server.py` | 发布课程、读取分镜上下文、生成续讲 |
| `server.py` 和 `voice.py` | 本机课堂、时间轴、离线导出和配音 |
| `movie.py` | 用播放器时间轴导出 PNG 和 MP4 |
| `ui/` | 白板绘图、物件移动、全屏播放和片尾回顾 |
| `lesson.schema.json` 和 `生成说明.txt` | 分镜的结构、画笔和编排规则 |
