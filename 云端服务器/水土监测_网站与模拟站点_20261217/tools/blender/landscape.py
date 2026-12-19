import math
import os
import random
import struct
import zlib

import bpy


ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.join(ROOT, 'lib', 'art')
os.makedirs(OUT, exist_ok=True)


def srgb(hex_value):
    value = hex_value.lstrip('#')
    channels = [int(value[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    linear = [v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4 for v in channels]
    return (*linear, 1.0)


def emission(name, color):
    material = bpy.data.materials.new(name)
    material.diffuse_color = srgb(color)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    nodes.clear()
    out = nodes.new('ShaderNodeOutputMaterial')
    shader = nodes.new('ShaderNodeEmission')
    shader.inputs['Color'].default_value = srgb(color)
    material.node_tree.links.new(shader.outputs['Emission'], out.inputs['Surface'])
    return material


def sky_gradient():
    material = bpy.data.materials.new('Sky | warm ivory to apricot')
    material.use_nodes = True
    nodes = material.node_tree.nodes
    nodes.clear()
    tex = nodes.new('ShaderNodeTexCoord')
    separate = nodes.new('ShaderNodeSeparateXYZ')
    ramp = nodes.new('ShaderNodeValToRGB')
    ramp.color_ramp.elements[0].position = 0.0
    ramp.color_ramp.elements[0].color = srgb('#efd7ba')
    ramp.color_ramp.elements[1].position = 1.0
    ramp.color_ramp.elements[1].color = srgb('#dce9e4')
    middle = ramp.color_ramp.elements.new(0.52)
    middle.color = srgb('#f8ead4')
    shader = nodes.new('ShaderNodeEmission')
    out = nodes.new('ShaderNodeOutputMaterial')
    material.node_tree.links.new(tex.outputs['Generated'], separate.inputs['Vector'])
    material.node_tree.links.new(separate.outputs['Z'], ramp.inputs['Fac'])
    material.node_tree.links.new(ramp.outputs['Color'], shader.inputs['Color'])
    material.node_tree.links.new(shader.outputs['Emission'], out.inputs['Surface'])
    return material


def collection(name):
    result = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(result)
    return result


LAYERS = {name: collection(name) for name in ('sky', 'hills', 'meadow', 'water', 'grass', 'soil')}


def mesh_object(layer, name, vertices, faces, materials, face_materials=None):
    mesh = bpy.data.meshes.new(name + ' mesh')
    mesh.from_pydata(vertices, [], faces)
    mesh.materials.clear()
    for material in materials:
        mesh.materials.append(material)
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    LAYERS[layer].objects.link(obj)
    if face_materials:
        for polygon, index in zip(mesh.polygons, face_materials):
            polygon.material_index = index
    return obj


def band(layer, name, points, y, bottom, material):
    vertices = [(x, y, z) for x, z in points]
    vertices += [(x, y, bottom) for x, _ in reversed(points)]
    return mesh_object(layer, name, vertices, [tuple(range(len(vertices)))], [material])


def disk(layer, name, cx, cz, rx, rz, y, material, sides=36):
    vertices = [(cx + math.cos(i * 2 * math.pi / sides) * rx, y,
                 cz + math.sin(i * 2 * math.pi / sides) * rz) for i in range(sides)]
    return mesh_object(layer, name, vertices, [tuple(range(sides))], [material])


def line_curve(layer, name, points, y, material, thickness=0.012):
    curve = bpy.data.curves.new(name + ' curve', 'CURVE')
    curve.dimensions = '3D'
    curve.resolution_u = 1
    curve.bevel_depth = thickness
    curve.bevel_resolution = 1
    spline = curve.splines.new('POLY')
    spline.points.add(len(points) - 1)
    for point, (x, z) in zip(spline.points, points):
        point.co = (x, y, z, 1)
    obj = bpy.data.objects.new(name, curve)
    LAYERS[layer].objects.link(obj)
    obj.data.materials.append(material)
    return obj


def ellipse_mesh(layer, name, ellipses, y, material):
    vertices, faces = [], []
    for cx, cz, rx, rz in ellipses:
        start = len(vertices)
        vertices.extend((cx + math.cos(i * 2 * math.pi / 32) * rx, y,
                         cz + math.sin(i * 2 * math.pi / 32) * rz) for i in range(32))
        faces.append(tuple(range(start, start + 32)))
    return mesh_object(layer, name, vertices, faces, [material])


# Common 16-unit wide orthographic composition. The 1600x560 camera shows
# 5.6 vertical units; the soil strip uses the same width and a 2-unit height.
bpy.ops.object.select_all(action='SELECT')
bpy.ops.object.delete(use_global=False)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = 16
scene.cycles.use_denoising = True
scene.render.resolution_x = 1600
scene.render.resolution_y = 560
scene.render.resolution_percentage = 100
scene.render.film_transparent = True
scene.view_settings.view_transform = 'Standard'
scene.view_settings.look = 'None'
scene.view_settings.exposure = 0
scene.view_settings.gamma = 1
scene.render.image_settings.color_depth = '8'
scene.render.image_settings.compression = 9
scene.world.color = (0, 0, 0)


camera_data = bpy.data.cameras.new('Landscape orthographic camera')
camera_data.type = 'ORTHO'
camera_data.ortho_scale = 16
camera_data.lens = 50
camera = bpy.data.objects.new('Landscape orthographic camera', camera_data)
scene.collection.objects.link(camera)
camera.location = (0, -25, 0)
camera.rotation_euler = (math.radians(90), 0, 0)
scene.camera = camera

# Sky: an emission gradient keeps the JPEG even and bright without a horizon seam.
sky = sky_gradient()
mesh_object('sky', 'Full-frame warm sky', [(-8.1, 15, -2.9), (8.1, 15, -2.9),
    (8.1, 15, 2.9), (-8.1, 15, 2.9)], [(0, 1, 2, 3)], [sky])
cloud = emission('Cloud | soft ivory', '#fff9ed')
cloud_warm = emission('Cloud | warm underside', '#f5ead7')
ellipse_mesh('sky', 'Soft cloud clusters', [
    (2.8, 1.75, .42, .14), (3.2, 1.82, .55, .20), (3.68, 1.76, .37, .13),
    (6.15, 1.30, .30, .11), (6.48, 1.37, .48, .17), (6.88, 1.30, .33, .12),
    (-3.3, 1.48, .26, .09), (-3.02, 1.54, .40, .14), (-2.67, 1.48, .26, .09)
], 14.5, cloud)
ellipse_mesh('sky', 'Cloud warm lower puffs', [
    (3.2, 1.69, .42, .08), (6.48, 1.27, .36, .07), (-3.02, 1.47, .28, .06)
], 14.4, cloud_warm)

# Three soft sage ridges overlap like a distant spring landscape.
hill_colors = ['#d5ddcb', '#c3d0b8', '#afc29f']
hill_mats = [emission('Hill ' + str(i + 1), color) for i, color in enumerate(hill_colors)]
xs = [-8.1 + 16.2 * i / 240 for i in range(241)]
for i, (base, amp, phase, y) in enumerate([(-.44, .42, .15, 11), (-.78, .34, 1.7, 9), (-1.06, .28, 2.6, 7)]):
    pts = []
    for x in xs:
        u = (x + 8) / 16
        z = base + amp * math.sin(2 * math.pi * (1.12 * u) + phase) + .12 * math.sin(2 * math.pi * (2.3 * u) + phase * .7)
        pts.append((x, z))
    band('hills', 'Sage ridge ' + str(i + 1), pts, y, -3.0, hill_mats[i])

# Meadow slope and a soft ochre footpath.
meadow_mat = emission('Meadow | muted spring green', '#c5d5af')
meadow_shadow = emission('Meadow | far field', '#d7dfc8')
path_mat = emission('Field path | ochre', '#d7b979')
path_light = emission('Field path | sunlit edge', '#e8d3a3')
meadow_pts = []
for x in xs:
    u = (x + 8) / 16
    meadow_pts.append((x, -1.16 + .14 * math.sin(2 * math.pi * (u * .8) + .5) + .045 * math.sin(2 * math.pi * u * 2.1)))
band('meadow', 'Rolling meadow', meadow_pts, 4, -3.0, meadow_mat)
# A pale second slope peeks through near the horizon.
far_pts = [(x, -1.00 + .07 * math.sin(2 * math.pi * ((x + 8) / 16) * 1.3 + 1.2)) for x in xs]
band('meadow', 'Meadow upper roll', far_pts, 4.4, -1.30, meadow_shadow)
path_centers = []
for i in range(161):
    x = -8.1 + 16.2 * i / 160
    u = (x + 8) / 16
    path_centers.append((x, -1.63 + .10 * math.sin(2 * math.pi * u * 1.15 + .5) + .035 * math.sin(2 * math.pi * u * 2.4)))
path_pts = [(x, z + .10) for x, z in path_centers] + [(x, z - .10) for x, z in reversed(path_centers)]
mesh_object('meadow', 'Ochre field path', [(x, 3.8, z) for x, z in path_pts], [tuple(range(len(path_pts)))], [path_mat])
edge_pts = [(x, z + .075) for x, z in path_centers]
line_curve('meadow', 'Path sunlit edge', edge_pts, 3.7, path_light, .012)

# Water occupies the lower fifth. All wave profiles use integer cycles over
# the 16-unit width so the left and right pixels repeat cleanly.
water_mat = emission('Water | soft sage reflection', '#a8c6b5')
water_light = emission('Water | pale ripples', '#d9e6d4')
water_mid = emission('Water | quiet current', '#8eaf9e')
water_xs = [-8.1 + 16.2 * i / 320 for i in range(321)]
water_top = [(x, -1.72 + .035 * math.sin(2 * math.pi * 7 * ((x + 8) / 16))) for x in water_xs]
band('water', 'Full-width water ribbon', water_top, 1, -3.05, water_mat)
for i, (base, amp, phase, material, width) in enumerate([
    (-1.98, .035, .6, water_light, .018), (-2.20, .025, 2.0, water_mid, .015),
    (-2.42, .032, 3.1, water_light, .020), (-2.66, .025, 4.0, water_mid, .014)
]):
    top = [(x, base + amp * math.sin(2 * math.pi * 8 * ((x + 8) / 16) + phase)) for x in water_xs]
    lower = [(x, z - width) for x, z in reversed(top)]
    mesh_object('water', 'Periodic water ripple ' + str(i + 1),
        [(x, .8, z) for x, z in top + lower], [tuple(range(len(top + lower)))], [material])

# Dense but airy stylized grass blades; deterministic geometry for repeatable renders.
grass_rng = random.Random(4407)
grass_palette = [
    emission('Grass | leaf green', '#94b778'), emission('Grass | fresh sage', '#adc98b'),
    emission('Grass | light leaf', '#c4d59b'), emission('Grass | olive leaf', '#819e67'),
    emission('Grass | dry seed head', '#c4a366'), emission('Grass | pale straw', '#dac58f')
]
vertices, faces, face_mats = [], [], []
for i in range(300):
    base_x = -8.15 + 16.3 * i / 299 + grass_rng.uniform(-.025, .025)
    height = grass_rng.uniform(.28, 1.10)
    lean = grass_rng.uniform(-.38, .38)
    width = grass_rng.uniform(.018, .052)
    base_z = -2.88 + grass_rng.uniform(-.035, .015)
    material_index = grass_rng.choices(range(6), weights=[28, 28, 18, 14, 8, 4])[0]
    # Tapered bending leaf as three connected ribbon quads in the camera plane.
    levels = [(0, 0.48), (.53, .72), (1, 0.0)]
    centers = [(base_x + lean * t + .06 * math.sin(t * math.pi), base_z + height * t) for t, _ in levels]
    for j in range(2):
        t0, w0 = levels[j]
        t1, w1 = levels[j + 1]
        x0, z0 = centers[j]
        x1, z1 = centers[j + 1]
        start = len(vertices)
        vertices.extend([(x0 - width * w0, -1.1, z0), (x0 + width * w0, -1.1, z0),
                         (x1 + width * w1, -1.1, z1), (x1 - width * w1, -1.1, z1)])
        faces.append((start, start + 1, start + 2, start + 3))
        face_mats.append(material_index)
mesh_object('grass', 'Field-edge grass blades', vertices, faces, grass_palette, face_mats)
# Small seed heads add the planned yellow-brown accents.
seed_mat = grass_palette[4]
for i in range(24):
    x = -7.8 + i * .68 + grass_rng.uniform(-.18, .18)
    z = -2.88 + grass_rng.uniform(.58, 1.0)
    line_curve('grass', 'Grass seed stem ' + str(i + 1), [(x, z - .12), (x + .015, z + .04)], -1.2, seed_mat, .009)
    ellipse_mesh('grass', 'Grass seed ' + str(i + 1), [(x + .02, z + .08, .035, .07)], -1.2, seed_mat)

# Soil strip: layered ochre cutaway, stones and fine roots.
soil_top = emission('Soil | top loam', '#c7a46d')
soil_mid = emission('Soil | warm earth', '#b58f5b')
soil_low = emission('Soil | deep ochre', '#9e7a4e')
soil_rock = emission('Soil | small stones', '#d8c49a')
soil_root = emission('Soil | roots', '#f0dfb5')
soil_green = emission('Soil | surface grass', '#92ae72')
soil_xs = [-8.1 + 16.2 * i / 200 for i in range(201)]
soil_surface = [(x, .63 + .045 * math.sin(2 * math.pi * ((x + 8) / 16) * 1.1)) for x in soil_xs]
band('soil', 'Soil top layer', soil_surface, -7, -1.05, soil_top)
mid_line = [(x, .08 + .055 * math.sin(2 * math.pi * ((x + 8) / 16) * 1.6 + .6)) for x in soil_xs]
mid_vertices = [(x, -7, z) for x, z in soil_surface] + [(x, -7, z) for x, z in reversed(mid_line)]
mesh_object('soil', 'Soil middle stratum', mid_vertices, [tuple(range(len(mid_vertices)))], [soil_mid])
low_line = [(x, -.46 + .04 * math.sin(2 * math.pi * ((x + 8) / 16) * 1.3 + 1.1)) for x in soil_xs]
low_vertices = [(x, -7.01, z) for x, z in mid_line] + [(x, -7.01, z) for x, z in reversed(low_line)]
mesh_object('soil', 'Soil lower stratum', low_vertices, [tuple(range(len(low_vertices)))], [soil_low])
for i, (x, z, rx, rz) in enumerate([
    (-6.8, .30, .13, .07), (-5.1, -.22, .10, .055), (-3.4, .36, .09, .05),
    (-1.2, -.63, .14, .07), (.9, .22, .12, .065), (2.8, -.16, .10, .06),
    (4.5, -.69, .15, .07), (6.4, .18, .11, .06), (7.3, -.34, .08, .05)
]):
    disk('soil', 'Rounded earth stone ' + str(i + 1), x, z, rx, rz, -7.05, soil_rock, sides=24)
# Branching roots descend from the soil surface.
for i, root_x in enumerate([-7.1, -5.8, -4.3, -2.7, -.8, .7, 2.1, 3.8, 5.4, 6.9]):
    surface_z = .63 + .045 * math.sin(2 * math.pi * ((root_x + 8) / 16) * 1.1)
    reach = .38 + (i % 4) * .10
    line_curve('soil', 'Root ' + str(i + 1), [(root_x, surface_z), (root_x + .04, surface_z - .16),
        (root_x - .06, surface_z - reach * .70), (root_x + .02, surface_z - reach)], -7.08, soil_root, .012)
    if i % 2 == 0:
        line_curve('soil', 'Root branch ' + str(i + 1), [(root_x - .04, surface_z - reach * .56),
            (root_x - .19, surface_z - reach * .76), (root_x - .31, surface_z - reach * .85)], -7.09, soil_root, .008)
# A grass fringe sits on the cutaway top edge.
for i in range(74):
    x = -8.0 + 16 * i / 73
    h = .13 + .12 * ((i * 7) % 11) / 10
    lean = .05 * math.sin(i * 1.7)
    pts = [(x, .62), (x + lean * .5, .62 + h * .60), (x + lean, .62 + h)]
    line_curve('soil', 'Surface grass ' + str(i + 1), pts, -7.1, soil_green, .012)


def optimize_png(path):
    signature = b'\x89PNG\r\n\x1a\n'
    with open(path, 'rb') as image_file:
        source = image_file.read()
    if not source.startswith(signature):
        raise ValueError('not a PNG: ' + path)
    chunks, offset = [], len(signature)
    idat, ihdr = [], None
    while offset < len(source):
        size = struct.unpack_from('>I', source, offset)[0]
        kind = source[offset + 4:offset + 8]
        payload = source[offset + 8:offset + 8 + size]
        chunks.append((kind, payload))
        if kind == b'IHDR':
            ihdr = payload
        elif kind == b'IDAT':
            idat.append(payload)
        offset += size + 12
        if kind == b'IEND':
            break
    if ihdr is None:
        raise ValueError('PNG is missing IHDR: ' + path)
    width, height, depth, color_type, _, _, interlace = struct.unpack('>IIBBBBB', ihdr)
    if depth != 8 or color_type != 6 or interlace != 0:
        raise ValueError('expected non-interlaced 8-bit RGBA PNG: ' + path)
    stride = width * 4
    decoded = zlib.decompress(b''.join(idat))
    previous = bytearray(stride)
    filtered = bytearray(height * (stride + 1))
    transparent = 0
    for y in range(height):
        source_start = y * (stride + 1)
        filter_type = decoded[source_start]
        row = bytearray(decoded[source_start + 1:source_start + stride + 1])
        for i in range(stride):
            left = row[i - 4] if i >= 4 else 0
            up = previous[i]
            upper_left = previous[i - 4] if i >= 4 else 0
            value = row[i]
            if filter_type == 1:
                value += left
            elif filter_type == 2:
                value += up
            elif filter_type == 3:
                value += (left + up) // 2
            elif filter_type == 4:
                estimate = left + up - upper_left
                distances = (abs(estimate - left), abs(estimate - up), abs(estimate - upper_left))
                predictor = left if distances[0] <= distances[1] and distances[0] <= distances[2] else up if distances[1] <= distances[2] else upper_left
                value += predictor
            elif filter_type != 0:
                raise ValueError('unknown PNG filter: ' + str(filter_type))
            row[i] = value & 255
        for x in range(0, stride, 4):
            if row[x + 3] == 0:
                row[x] = row[x + 1] = row[x + 2] = 0
                transparent += 1
        if os.path.basename(path) == 'water.png':
            right = stride - 4
            for channel in range(4):
                edge = (row[channel] + row[right + channel] + 1) // 2
                row[channel] = row[right + channel] = edge
        out_start = y * (stride + 1)
        filtered[out_start] = 1
        for i in range(stride):
            filtered[out_start + 1 + i] = (row[i] - (row[i - 4] if i >= 4 else 0)) & 255
        previous = row
    compressed = zlib.compress(filtered, 9)

    def chunk(kind, payload):
        checksum = zlib.crc32(kind + payload) & 0xffffffff
        return struct.pack('>I', len(payload)) + kind + payload + struct.pack('>I', checksum)

    output = bytearray(signature)
    inserted_idat = False
    for kind, payload in chunks:
        if kind == b'IDAT':
            if not inserted_idat:
                output.extend(chunk(b'IDAT', compressed))
                inserted_idat = True
        else:
            output.extend(chunk(kind, payload))
    with open(path, 'wb') as image_file:
        image_file.write(output)
    print('PNG_OPTIMIZED', os.path.basename(path), width, height,
          'transparent_pixels', transparent, 'bytes', len(source), '->', len(output))


def render_layer(name, filename, width=1600, height=560, jpg=False):
    for layer_name, layer in LAYERS.items():
        visible = layer_name == name
        for obj in layer.objects:
            obj.hide_render = not visible
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.camera.data.ortho_scale = 16
    path = os.path.join(OUT, filename)
    scene.render.film_transparent = not jpg
    if jpg:
        scene.render.image_settings.file_format = 'JPEG'
        scene.render.image_settings.color_mode = 'RGB'
        scene.render.image_settings.quality = 88
    else:
        scene.render.image_settings.file_format = 'PNG'
        scene.render.image_settings.color_mode = 'RGBA'
        scene.render.image_settings.color_depth = '8'
        scene.render.image_settings.compression = 9
    scene.render.filepath = path
    bpy.ops.render.render(write_still=True)
    if not jpg:
        optimize_png(path)
    size = os.path.getsize(path)
    print('RENDERED', filename, width, height, size, 'bytes')


render_layer('sky', 'sky.jpg', jpg=True)
render_layer('hills', 'hills.png')
render_layer('meadow', 'meadow.png')
render_layer('water', 'water.png')
render_layer('grass', 'grass.png')
render_layer('soil', 'soil.png', width=1600, height=200)
print('ASSETS', OUT)
for filename in sorted(os.listdir(OUT)):
    print('ASSET', filename, os.path.getsize(os.path.join(OUT, filename)), 'bytes')
