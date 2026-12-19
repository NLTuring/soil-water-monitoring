"""Render the saved field scene and a tight animation pass for the water only.
Blender 4.5 LTS: blender -b --disable-autoexec floodplain.blend -P current.py
"""
from pathlib import Path
import bpy

out = Path(__file__).resolve().parents[2] / '.field-work' / 'renders'
scene = bpy.context.scene
render = scene.render
prefs = bpy.context.preferences.addons['cycles'].preferences
try:
    prefs.compute_device_type = 'OPTIX'
    prefs.get_devices()
    for device in prefs.devices:
        device.use = device.type == 'OPTIX'
    if any(d.use for d in prefs.devices):
        scene.cycles.device = 'GPU'
except TypeError:
    scene.cycles.device = 'CPU'

print('Station 01 orientation:', bpy.data.objects['Station 01'].rotation_euler.z, flush=True)
scene.cycles.samples = 42
import sys
if '--portrait' in sys.argv:
    # Extend the original camera gate upward, leaving every pixel below it registered.
    # This gives the phone controls sky to sit on, without scaling the landscape.
    scene.use_nodes = False
    render.resolution_x, render.resolution_y = 1470, 860
    scene.camera.data.shift_y = (860-600) / (2*1470)
    render.filepath = str(out / 'portrait.png')
    bpy.ops.render.render(write_still=True)
    raise SystemExit(0)

render.resolution_x, render.resolution_y = 2940, 1200
render.use_persistent_data = True
render.filepath = str(out / 'meander.png')
save = next(n for n in scene.node_tree.nodes if n.type == 'OUTPUT_FILE')
save.base_path = str(out)
save.file_slots[0].path = 'meander-water-'
bpy.ops.render.render(write_still=True)

# Animate in world space so apparent wave speed falls off with depth.
# All three ripple octaves run over the original deformed mesh / refractive bed.
scene.use_nodes = False
bpy.context.view_layer.use_pass_object_index = False
render.resolution_x, render.resolution_y = 1960, 800
render.use_border = render.use_crop_to_border = True
render.border_min_x, render.border_max_x = .1875, .6875
render.border_min_y, render.border_max_y = 0, .5
render.fps = 24
scene.cycles.samples = 10
scene.cycles.max_bounces = 4
scene.cycles.use_animated_seed = False
flow = bpy.data.materials['Spring water'].node_tree.nodes['Current'].inputs['Location']
frames = out / 'current'
frames.mkdir(exist_ok=True)
for i in range(120):
    t = i / render.fps
    flow.default_value = (.062*t, .71*t, .029*t)
    render.filepath = str(frames / ('%03d.png' % i))
    bpy.ops.render.render(write_still=True)
