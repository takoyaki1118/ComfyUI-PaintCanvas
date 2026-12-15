"""PaintCanvas node: paint on a canvas inside the node, output only
the painted layer cropped to a rectangular selection.

The underlay (reference image) is display-only:
  * uploaded from the node UI, or
  * fed through the optional `underlay` IMAGE input, in which case an
    execution sends a preview back to the frontend so it can be shown
    (and moved/scaled) under the paint layer.
It never reaches the output.  See paint_core.py.
"""

from __future__ import annotations

import hashlib
import os

import numpy as np
import torch

from .paint_core import parse_state, render_output


def _save_underlay_preview(underlay, unique_id):
    """Save the first underlay frame to ComfyUI's temp dir.

    Returns a UI image descriptor list, or None when unavailable.
    """
    try:
        import folder_paths
        from PIL import Image

        frame = underlay[0]
        arr = (frame.detach().cpu().numpy() * 255.0).clip(0, 255).astype(np.uint8)
        if arr.ndim == 2:
            arr = np.stack([arr] * 3, axis=-1)
        if arr.shape[-1] == 1:
            arr = np.repeat(arr, 3, axis=-1)
        mode = "RGBA" if arr.shape[-1] == 4 else "RGB"
        img = Image.fromarray(arr[:, :, :4] if mode == "RGBA" else arr[:, :, :3], mode)

        temp_dir = folder_paths.get_temp_directory()
        os.makedirs(temp_dir, exist_ok=True)
        # Deterministic name per node: overwritten on each execution,
        # the frontend cache-busts when loading it.
        filename = f"paintcanvas_underlay_{unique_id}.png"
        img.save(os.path.join(temp_dir, filename))
        return [{"filename": filename, "subfolder": "", "type": "temp"}]
    except Exception as e:  # preview is best-effort; output must not fail
        print(f"[ComfyUI-PaintCanvas] underlay preview failed: {e}")
        return None


class PaintCanvas:
    """Simple paint canvas with a movable underlay and a rectangular
    output selection.  Only the painted layer is output."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                # Frontend-managed JSON (canvas size, selection, paint
                # layer PNG, underlay transform).  Hidden by the JS.
                "state": ("STRING", {"default": "{}", "multiline": True}),
            },
            "optional": {
                "underlay": ("IMAGE",),
            },
            "hidden": {
                "unique_id": "UNIQUE_ID",
            },
        }

    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("image", "mask")
    FUNCTION = "render"
    CATEGORY = "image/paint"
    DESCRIPTION = (
        "Paint on a canvas inside the node. Place an underlay "
        "(reference) image, move/scale it, and drag a rectangle to "
        "choose the output region. Only the painted layer is output; "
        "the underlay never appears in the result. The mask output "
        "is the painted alpha."
    )

    @classmethod
    def IS_CHANGED(cls, state="{}", underlay=None, unique_id=None):
        # Repainting / moving the selection must re-run the node even
        # though no input socket changed.
        return hashlib.sha256((state or "").encode("utf-8")).hexdigest()

    def render(self, state="{}", underlay=None, unique_id=None):
        image, mask = render_output(parse_state(state))
        result = (
            torch.from_numpy(image).unsqueeze(0),   # (1, H, W, 3)
            torch.from_numpy(mask).unsqueeze(0),    # (1, H, W)
        )
        if underlay is not None:
            preview = _save_underlay_preview(underlay, unique_id or "node")
            if preview:
                return {"ui": {"underlay_preview": preview}, "result": result}
        return result
