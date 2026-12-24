"""PaintCanvas node: paint on a canvas inside the node, output only
the painted layer cropped to a rectangular selection.

The underlay (reference image) is display-only:
  * uploaded from the node UI, or
  * fed through the optional `underlay` IMAGE input, in which case an
    execution sends a preview back to the frontend so it can be shown
    (and moved/scaled) under the paint layer.
It never reaches the output.  See paint_core.py.

Checkpoint pause for two-stage generation: connect stage 1's image
to the optional `image` input and this node's output to stage 2.
With pause_mode="pause" (the default) execution interrupts at this
node after handing the incoming image to the frontend, which loads
it into the paint layer and flips the mode to "resume".  Edit, queue
again, and the edited paint layer flows into stage 2; the frontend
then flips the mode back to "pause" for the next fresh run.  Upstream
nodes stay cached between the two queues on a local ComfyUI, so
stage 1 is not regenerated.  pause_mode="off" disables the stop
(the `image` input is then ignored).
"""

from __future__ import annotations

import hashlib
import os

import numpy as np
import torch

from .paint_core import parse_state, pause_mode, render_output

try:
    from comfy.model_management import InterruptProcessingException
except Exception:  # outside ComfyUI (unit tests, tooling)
    class InterruptProcessingException(Exception):
        pass


def _save_temp_preview(frame, filename):
    """Save one IMAGE frame (H, W, C tensor) to ComfyUI's temp dir.

    Returns a UI image descriptor list, or None when unavailable.
    """
    try:
        import folder_paths
        from PIL import Image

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
        img.save(os.path.join(temp_dir, filename))
        return [{"filename": filename, "subfolder": "", "type": "temp"}]
    except Exception as e:  # preview is best-effort; output must not fail
        print(f"[ComfyUI-PaintCanvas] temp preview failed: {e}")
        return None


def _notify_pause(unique_id, preview):
    """Tell the frontend execution stopped here for editing.

    The frontend loads the preview into this node's paint layer and
    flips pause_mode to "resume".  Best-effort: with no frontend
    listening (API-only run) the image stays in the temp dir and can
    be pulled in later with the node's import button.
    """
    try:
        from server import PromptServer

        PromptServer.instance.send_sync(
            "paintcanvas_pause",
            {"node_id": str(unique_id), "image": preview[0] if preview else None},
        )
    except Exception as e:
        print(f"[ComfyUI-PaintCanvas] pause notify failed: {e}")


class PaintCanvas:
    """Simple paint canvas with a movable underlay and a rectangular
    output selection.  Only the painted layer is output.  Optionally
    acts as a checkpoint pause between two generation stages."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                # Frontend-managed JSON (canvas size, selection, paint
                # layer PNG, underlay transform, pause mode).  Hidden
                # by the JS.
                "state": ("STRING", {"default": "{}", "multiline": True}),
            },
            "optional": {
                "underlay": ("IMAGE",),
                # Stage-1 image for the checkpoint pause.  In pause
                # mode execution stops here for editing; in resume
                # mode the edited paint layer is output instead.
                "image": ("IMAGE",),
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
        "is the painted alpha. Connect a stage-1 image to `image` "
        "to pause execution here, edit it on the canvas, and resume "
        "into stage 2 on the next queue."
    )

    @classmethod
    def IS_CHANGED(cls, state="{}", underlay=None, image=None, unique_id=None):
        # Repainting / moving the selection / flipping the pause mode
        # must re-run the node even though no input socket changed.
        return hashlib.sha256((state or "").encode("utf-8")).hexdigest()

    def render(self, state="{}", underlay=None, image=None, unique_id=None):
        parsed = parse_state(state)
        mode = pause_mode(parsed)

        if image is not None and mode == "pause":
            # Checkpoint: hand the incoming (stage-1) image to the
            # frontend paint layer, then stop execution before
            # anything downstream (stage 2) runs.  Only the first
            # frame of a batch is handed over.
            preview = _save_temp_preview(
                image[0], f"paintcanvas_pause_{unique_id or 'node'}.png")
            _notify_pause(unique_id or "node", preview)
            raise InterruptProcessingException()

        image_out, mask = render_output(parsed)
        result = (
            torch.from_numpy(image_out).unsqueeze(0),   # (1, H, W, 3)
            torch.from_numpy(mask).unsqueeze(0),        # (1, H, W)
        )
        ui = {}
        if underlay is not None:
            preview = _save_temp_preview(
                underlay[0], f"paintcanvas_underlay_{unique_id or 'node'}.png")
            if preview:
                ui["underlay_preview"] = preview
        if image is not None and mode == "resume":
            # Edited image just flowed downstream; tell the frontend
            # to arm the pause again for the next fresh run.
            ui["pause_resumed"] = [True]
        if ui:
            return {"ui": ui, "result": result}
        return result
