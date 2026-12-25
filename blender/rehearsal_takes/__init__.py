# SPDX-License-Identifier: MIT
"""Rehearsal Takes: explore, watch and pick previs takes from Rehearsal Studio.

Loads as a legacy add-on (bl_info, Blender 4.0 and 4.1) and as an extension
(blender_manifest.toml, Blender 4.2 and later).

Only the interface is imported here. build.py, render.py and cli.py are
imported lazily by the operators that need them, so the add-on registers
even when run headless for rendering only.
"""

bl_info = {
    "name": "Rehearsal Takes",
    "author": "Rehearsal Studio",
    "version": (0, 1, 0),
    "blender": (4, 0, 0),
    "location": "3D Viewport > Sidebar (N) > Rehearsal",
    "description": "Explore, watch and pick previs takes from Rehearsal Studio",
    "category": "Animation",
}

if "ui" in locals():
    import importlib

    ui = importlib.reload(ui)  # noqa: F821
else:
    from . import ui


def register():
    ui.register()


def unregister():
    ui.unregister()
