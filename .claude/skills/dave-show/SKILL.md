---
name: dave-show
description: Use when you create or work with visual files (images, 3D models, videos) and want to show them to the user through Dave - Dror's Asset Viewing Experience. Also use when the user says "show me", "open in Dave", "view this file", "let me annotate", or when you generate screenshots, renders, diagrams, or any visual output. Triggers on file creation of .png, .jpg, .webp, .glb, .fbx, .mp4, .svg and other visual formats.
---

# Dave Show - Display Files in Dave

Show files you create to the user through Dave, a powerful asset viewer with annotation, zoom, 3D model inspection, and more. Works with images, 3D models, video, audio, fonts, and documents.

## Quick Start

```bash
# 1. Start the helper if it is not running (it only answers this computer)
curl -s http://localhost:7778/api/control/state -o /dev/null || { node ~/.claude/skills/dave-show/dave-helper.cjs & sleep 1; }

# 2. Show a file. Use one short session name for this whole conversation.
curl -s -X POST http://localhost:7778/api/control/show \
  -H 'Content-Type: application/json' \
  -d '{"files":["/absolute/path/to/file.png"], "fullscreen": 0, "session": "logo-review"}'
# -> {"ok":true, "connected":false, "url":"https://dave-viewer.vercel.app/?server=...&session=logo-review", ...}

# 3. Only when "connected" is false: open the returned url. The files are waiting for it.
open "<url from the reply>"
```

Always start with `show`. The helper only hands over files that were shown, so a link you build yourself with `?file=` opens an empty Dave.

Stop the helper when the user is done with Dave, if you started it.

## Sessions

Each `session` has its own Dave tab, so two conversations do not replace each other's files. Pass the same `session` in every command (`"session"` in the JSON body, `?session=` for `state`). Leave it out everywhere to use one shared tab.

## API Reference

All endpoints are on `http://localhost:7778`.

### Show Files

Load files into Dave's grid. Set `fullscreen` to open one file immediately.

```bash
curl -s -X POST http://localhost:7778/api/control/show \
  -H 'Content-Type: application/json' \
  -d '{
    "files": ["/path/to/image1.png", "/path/to/image2.jpg"],
    "fullscreen": 0
  }'
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `files` | string[] | required | Absolute paths to files |
| `fullscreen` | number | -1 | Index of file to open fullscreen (-1 = grid only) |
| `clear` | boolean | true | Clear existing files first. `false` adds to them |
| `session` | string | "default" | Which Dave tab to use |

### Open Annotation Mode

Opens annotation tools so the user can draw on an image. Use this when you want user feedback on a design, screenshot, or mockup.

```bash
curl -s -X POST http://localhost:7778/api/control/annotate \
  -H 'Content-Type: application/json' \
  -d '{"tool": "arrow", "color": "#ff3333"}'
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `fileIndex` | number | current | Index of image file to annotate |
| `tool` | string | "pen" | Tool: pen, line, arrow, rect, circle, text, number, highlighter |
| `color` | string | "#ff3333" | Annotation color (hex) |

### Navigate

Control which file is shown, zoom level, etc.

```bash
curl -s -X POST http://localhost:7778/api/control/navigate \
  -H 'Content-Type: application/json' \
  -d '{"action": "next"}'
```

| Action | Description |
|--------|-------------|
| `next` | Next file in viewer |
| `prev` | Previous file |
| `close` | Close fullscreen |
| `fullscreen:N` | Open file at index N fullscreen |
| `page:N` | Go to grid page N |
| `zoom:fit` | Fit image to screen |
| `zoom:100` | 100% zoom |

### Read State

Get current Dave state — what's loaded, fullscreen status, annotations.

```bash
curl -s http://localhost:7778/api/control/state
```

Add `?session=NAME` if you use one. Returns JSON with:

- `loaded`: the files and grid page
- `fullscreen`: `active`, `fileName` and `path` of the open file
- `annotation`: `active`, `tool` and the `strokes` on the open picture
- `annotatedFiles`: every picture with marks, each with `path`, `imageSize`, `viewRotation` and `strokes`

Positions (`start`, `end`, `points`) are fractions of the picture from its top left corner: `{"x": 0.5, "y": 0.25}` is halfway across and a quarter down. Multiply by `imageSize` for pixels. When `viewRotation` is not 0 the user turned the picture clockwise by that many degrees, and positions refer to the turned picture.

If no Dave tab is open for the session, this returns an error at once. Open the `url` from `show` first.

### Serve a File

Direct file access, used by Dave itself. Works only for files that were shown:

```bash
curl -s "http://localhost:7778/api/file?path=/absolute/path/to/file.png" -o output.png
```

## Common Workflows

### Show a generated image for review
```bash
# After generating/saving an image
curl -s -X POST http://localhost:7778/api/control/show \
  -H 'Content-Type: application/json' \
  -d '{"files":["/path/to/generated-image.png"], "fullscreen": 0}'
```

### Show image and ask user to annotate feedback
```bash
# Show the image
curl -s -X POST http://localhost:7778/api/control/show \
  -H 'Content-Type: application/json' \
  -d '{"files":["/path/to/mockup.png"], "fullscreen": 0}'
sleep 1
# Open annotation with arrow tool
curl -s -X POST http://localhost:7778/api/control/annotate \
  -H 'Content-Type: application/json' \
  -d '{"tool": "arrow", "color": "#ff3333"}'
# Tell the user: "I've opened your mockup in Dave with annotation tools.
# Draw arrows or circles on anything you want changed, then tell me when done."
# Later, read annotations:
curl -s http://localhost:7778/api/control/state
```

### Compare multiple images side by side
```bash
curl -s -X POST http://localhost:7778/api/control/show \
  -H 'Content-Type: application/json' \
  -d '{"files":["/path/v1.png", "/path/v2.png", "/path/v3.png"], "fullscreen": -1}'
```

### Show a 3D model
```bash
curl -s -X POST http://localhost:7778/api/control/show \
  -H 'Content-Type: application/json' \
  -d '{"files":["/path/to/model.glb"], "fullscreen": 0}'
```

## Supported File Types

| Category | Extensions |
|----------|-----------|
| Images | .png, .jpg, .jpeg, .gif, .webp, .svg, .bmp, .tiff, .ico |
| 3D Models | .glb, .gltf, .fbx, .obj, .dae, .stl, .ply, .3ds |
| Video | .mp4, .webm, .mov, .avi, .mkv |
| Audio | .mp3, .wav, .ogg, .flac, .m4a |
| Fonts | .ttf, .otf, .woff, .woff2 |
| Documents | .pdf, .txt, .md, .json, .csv |

## Troubleshooting

| Issue | Fix |
|-------|-----|
| "Connection refused" | Helper not running. Start it with `node ~/.claude/skills/dave-show/dave-helper.cjs &` |
| "File not found" | Use absolute paths, not relative |
| State says "Dave is not open" | Open the `url` returned by `show` |
| Files don't appear in Dave | Check that `session` is the same in the command and in the tab's address |
| 403 for a file | It was not shown. Send it with `show` first |
