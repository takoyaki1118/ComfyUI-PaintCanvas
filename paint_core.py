"""Core image logic for the PaintCanvas node.

Deliberately free of torch / ComfyUI imports so it can be unit-tested
anywhere.  The node class in nodes.py wraps these numpy results into
torch tensors.

State JSON (produced by web/js/paintCanvas.js, stored in the node's
`state` widget so it travels with the workflow):

    {
      "version": 1,
      "canvas": {"w": 1024, "h": 1024},
      "selection": {"x": 0, "y": 0, "w": 1024, "h": 1024},
      "bg": "#ffffff" | "transparent",
      "paint": "data:image/png;base64,...." | null,
      "underlay": {...} | null,       # display only, never read here
      "pause_mode": "off" | "pause" | "resume"
    }

Checkpoint pause (two-stage generation): with an IMAGE connected to
the node's `image` input and pause_mode="pause", execution stops at
this node (interrupt) after handing the incoming image to the
frontend, which loads it into the paint layer and flips the mode to
"resume".  The user edits, queues again, and the edited paint layer
is output downstream instead of the incoming image.

The underlay is a frontend-only reference layer.  Nothing in this
module ever looks at it, which is what guarantees "only what was
painted is output".
"""

from __future__ import annotations

import base64
import io
import json

import numpy as np
from PIL import Image

DEFAULT_CANVAS_W = 1024
DEFAULT_CANVAS_H = 1024
MIN_CANVAS = 16
MAX_CANVAS = 8192


def parse_state(state_json):
    """Parse the state widget value into a dict ({} on any problem)."""
    if isinstance(state_json, dict):
        return state_json
    if not state_json or not isinstance(state_json, str):
        return {}
    try:
        data = json.loads(state_json)
    except (ValueError, TypeError):
        return {}
    return data if isinstance(data, dict) else {}


def _clamp_int(value, lo, hi, fallback):
    try:
        value = int(round(float(value)))
    except (TypeError, ValueError):
        return fallback
    return max(lo, min(hi, value))


def canvas_size(state):
    canvas = state.get("canvas") or {}
    w = _clamp_int(canvas.get("w"), MIN_CANVAS, MAX_CANVAS, DEFAULT_CANVAS_W)
    h = _clamp_int(canvas.get("h"), MIN_CANVAS, MAX_CANVAS, DEFAULT_CANVAS_H)
    return w, h


def selection_rect(state, canvas_w, canvas_h):
    """Selection clamped inside the canvas; full canvas if invalid."""
    sel = state.get("selection") or {}
    x = _clamp_int(sel.get("x"), 0, canvas_w - 1, 0)
    y = _clamp_int(sel.get("y"), 0, canvas_h - 1, 0)
    w = _clamp_int(sel.get("w"), 1, canvas_w - x, canvas_w - x)
    h = _clamp_int(sel.get("h"), 1, canvas_h - y, canvas_h - y)
    return x, y, w, h


def decode_paint_layer(state, canvas_w, canvas_h):
    """Return the painted layer as an RGBA uint8 array (H, W, 4).

    Missing / broken paint data yields a fully transparent layer.
    A size mismatch (canvas resized after painting) is padded/cropped
    from the top-left, matching the frontend behaviour.
    """
    layer = np.zeros((canvas_h, canvas_w, 4), dtype=np.uint8)
    paint = state.get("paint")
    if not paint or not isinstance(paint, str):
        return layer
    b64 = paint.split(",", 1)[1] if paint.startswith("data:") else paint
    try:
        raw = base64.b64decode(b64, validate=False)
        img = Image.open(io.BytesIO(raw)).convert("RGBA")
    except Exception:
        return layer
    arr = np.asarray(img)
    h = min(canvas_h, arr.shape[0])
    w = min(canvas_w, arr.shape[1])
    layer[:h, :w] = arr[:h, :w]
    return layer


def parse_bg(state):
    """Return (r, g, b) 0-255, or None for a transparent background."""
    bg = state.get("bg")
    if bg is None:
        return (255, 255, 255)
    if isinstance(bg, str):
        if bg.lower() == "transparent":
            return None
        text = bg.lstrip("#")
        if len(text) == 6:
            try:
                return tuple(int(text[i:i + 2], 16) for i in (0, 2, 4))
            except ValueError:
                pass
    return (255, 255, 255)


def render_output(state):
    """Render the node output from a parsed state dict.

    Returns (image, mask):
      image: float32 array (H, W, 3) in [0, 1], selection-cropped,
             painted layer composited over the background colour
             (over black when the background is transparent).
      mask:  float32 array (H, W) in [0, 1], the painted alpha.
    """
    canvas_w, canvas_h = canvas_size(state)
    x, y, w, h = selection_rect(state, canvas_w, canvas_h)
    layer = decode_paint_layer(state, canvas_w, canvas_h)[y:y + h, x:x + w]

    alpha = layer[:, :, 3:4].astype(np.float32) / 255.0
    paint_rgb = layer[:, :, :3].astype(np.float32) / 255.0
    bg = parse_bg(state)
    if bg is None:
        bg_rgb = np.zeros((1, 1, 3), dtype=np.float32)
    else:
        bg_rgb = np.array(bg, dtype=np.float32).reshape(1, 1, 3) / 255.0
    image = paint_rgb * alpha + bg_rgb * (1.0 - alpha)
    mask = alpha[:, :, 0]
    return np.ascontiguousarray(image, dtype=np.float32), \
        np.ascontiguousarray(mask, dtype=np.float32)


PAUSE_MODES = ("off", "pause", "resume")


def pause_mode(state):
    """Checkpoint-pause mode from state; "pause" when unset/invalid.

    Defaulting to "pause" means simply connecting an IMAGE to the
    node's `image` input gives the stop-edit-resume behaviour; with
    nothing connected the mode has no effect.
    """
    mode = state.get("pause_mode")
    return mode if mode in PAUSE_MODES else "pause"
