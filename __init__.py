"""ComfyUI-PaintCanvas

A single node with a simple paint canvas:
  * brush / eraser painting inside the node
  * an underlay (reference) image that can be placed, moved and
    scaled, but is never output
  * a rectangular selection that defines the output region
  * IMAGE (painted layer over the chosen background) + MASK
    (painted alpha) outputs
"""

from .nodes import PaintCanvas

NODE_CLASS_MAPPINGS = {
    "PaintCanvas": PaintCanvas,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "PaintCanvas": "Paint Canvas",
}

WEB_DIRECTORY = "./web"

__all__ = ["NODE_CLASS_MAPPINGS", "NODE_DISPLAY_NAME_MAPPINGS", "WEB_DIRECTORY"]
