"""A river monitoring field in metres. Render with Blender 4.5 LTS in background mode.
The sample basin is an illustration, not a reconstruction of actual site coordinates.
Run fetch_nature.py once before rendering. See README for build commands.
"""
import bpy, math, sys, random, argparse, json, time
from pathlib import Path
from math import sin,cos,pi,exp,sqrt,radians,tau
from mathutils import Vector, Matrix, Euler
import numpy as np

root = Path(__file__).resolve().parents[2]
work = root / '.field-work'
src, out = work / 'sources', work / 'renders'
out.mkdir(exist_ok=True,parents=True)
parser = argparse.ArgumentParser()
parser.add_argument('--width', type=int, default=1470)
parser.add_argument('--samples', type=int, default=8)
parser.add_argument('--name', default='test')
parser.add_argument('--quality', type=int, default=1)
parser.add_argument('--save', action='store_true')
parser.add_argument('--cpu', action='store_true')
parser.add_argument('--view', choices=['river', 'instrument'], default='river')
parser.add_argument('--mask', action='store_true', help='Also export the visible portion of the stream')
args = parser.parse_args(sys.argv[sys.argv.index('--')+1:] if '--' in sys.argv else [])
rng = random.Random(577)
rand, unif, pick = rng.random,rng.uniform,rng.choice
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
if not args.cpu:
    prefs = bpy.context.preferences.addons['cycles'].preferences
    try:
        prefs.compute_device_type = 'OPTIX'
        prefs.get_devices()
        for d in prefs.devices: d.use = d.type=='OPTIX'
        if any(d.use for d in prefs.devices): scene.cycles.device='GPU'
    except TypeError:
        print('Using CPU for rendering.')
scene.render.resolution_x = args.width
scene.render.resolution_y = round(args.width/2.45)
scene.render.resolution_percentage = 100
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGB'
scene.render.image_settings.color_depth = '8'
scene.render.film_transparent = False
scene.cycles.samples = args.samples
scene.cycles.use_denoising = True
scene.cycles.adaptive_threshold = 0.02
scene.cycles.max_bounces = 6
scene.cycles.transparent_max_bounces = 10
scene.cycles.diffuse_bounces = 2
scene.cycles.transmission_bounces = 4
scene.cycles.glossy_bounces = 3
scene.cycles.sample_clamp_indirect = 4.
scene.cycles.blur_glossy = 0.7
scene.view_settings.view_transform = 'AgX'
scene.view_settings.look = 'AgX - Medium High Contrast'
scene.view_settings.exposure = 0.61
scene.world = bpy.data.worlds.new('Daylight')
scene.world.use_nodes=True
bpy.context.preferences.filepaths.save_version=0
scene.render.filepath=str(out/(args.name+'.png'))

def group(name):
    obj = bpy.data.collections.new(name)
    scene.collection.children.link(obj)
    return obj

collection = group('Sky & sun')
def add(data, label, pos=(0,0,0), rot=(0,0,0), scale=(1,1,1)):
    o=bpy.data.objects.new(label,data)
    collection.objects.link(o)
    o.location=pos
    o.rotation_euler=rot
    o.scale=scale
    return o

def rgba(s):
    if not isinstance(s,str):return (*s,1) if len(s)==3 else s
    c=[int(s[i:i+2],16)/255 for i in (0,2,4)]
    return tuple(((v+.055)/1.055)**2.4 if v>.04045 else v/12.92 for v in c)+(1,)

def node(tree, kind, x=0, y=0, **kw):
    n=tree.nodes.new('ShaderNode'+kind);n.location=(x,y)
    for k,v in kw.items():n.inputs[k].default_value=v
    return n

def connect(tree,a,b):
    tree.links.new(a,b)
    return a

def product(tree,A,B,x,y,fac=1,mode='MULTIPLY'):
    n=node(tree,'MixRGB',x,y);n.blend_type=mode;n.inputs[0].default_value=fac
    for k,v in enumerate([A,B],1):
        if isinstance(v,bpy.types.NodeSocket):connect(tree,v,n.inputs[k])
        else:n.inputs[k].default_value=rgba(v)
    return n.outputs[0]

def material(name,base,rough=.65,metal=0,glow=0):
    m=bpy.data.materials.new(name)
    m.diffuse_color=rgba(base);m.use_nodes=True
    shader=m.node_tree.nodes.get('Principled BSDF')
    shader.inputs['Base Color'].default_value=m.diffuse_color
    shader.inputs['Metallic'].default_value=metal
    shader.inputs['Roughness'].default_value=rough
    if glow:
        shader.inputs['Emission Color'].default_value=rgba(base)
        shader.inputs['Emission Strength'].default_value=glow
    return m

def textured(name,asset,size=2.5,tint=(1,1,1),bump=.04,rough=.78):
    m=material(name,'926242',rough)
    t=m.node_tree; sh=t.nodes.get('Principled BSDF')
    tc=node(t,'TexCoord',-1100,0)
    vec=node(t,'VectorMath',-915,0);vec.operation='SCALE'
    connect(t,tc.outputs['Object'],vec.inputs[0]);vec.inputs['Scale'].default_value=1/size
    tex=node(t,'TexImage',-700,250);tex.image=bpy.data.images.load(str(src/(asset+'_Diffuse.jpg')),check_existing=True)
    connect(t,vec.outputs[0],tex.inputs[0])
    col=product(t,tex.outputs[0],tint,-340,230)
    connect(t,col,sh.inputs[0])
    if bump:
        height=node(t,'TexImage',-685,-150);height.image=bpy.data.images.load(str(src/(asset+'_Displacement.jpg')),check_existing=True)
        height.image.colorspace_settings.name='Non-Color'
        connect(t,vec.outputs[0],height.inputs[0])
        n=node(t,'Bump',-300,-50,Strength=.76,Distance=bump)
        connect(t,height.outputs[0],n.inputs['Height']);connect(t,n.outputs[0],sh.inputs['Normal'])
    return m

def daylight(angle=1.1,strength=.93,sunpower=4.7):
    tree=scene.world.node_tree
    sky=node(tree,'TexEnvironment',-530,0)
    sky.image=bpy.data.images.load(str(src/'sky.hdr'))
    vec=node(tree,'TexCoord',-1040,0)
    mp=node(tree,'Mapping',-820,0)
    mp.inputs['Rotation'].default_value[2]=angle
    connect(tree,vec.outputs['Generated'],mp.inputs[0]);connect(tree,mp.outputs[0],sky.inputs[0])
    # Suppress the tiny HDR sun, match the broad low-angle sun below.
    clip=node(tree,'VectorMath',-230,80);clip.operation='MINIMUM';clip.inputs[1].default_value=(5,5,5)
    connect(tree,sky.outputs[0],clip.inputs[0])
    bg=tree.nodes.get('Background');connect(tree,clip.outputs[0],bg.inputs[0]);bg.inputs[1].default_value=strength
    sun=bpy.data.lights.new('Morning sun','SUN');sun.energy=sunpower;sun.angle=.045;sun.color=(1,.876,.69)
    add(sun,'Morning sun',(3,1,12),Vector((0.72,-.12,-.64)).to_track_quat('-Z','Y').to_euler())

def camera(pos=(0,0,2.7),angle=-5, lens=21):
    cam=bpy.data.cameras.new('Valley panorama')
    obj=add(cam,cam.name,pos,(radians(90+angle),0,0))
    scene.camera=obj
    cam.lens=lens;cam.sensor_width=36;cam.clip_end=4000;cam.clip_start=.02
    return obj

def mesh(name,vertices,faces,mats=(),ids=None,smooth=False,create=True):
    data=bpy.data.meshes.new(name)
    data.from_pydata(vertices,[],faces)
    for mat in mats:data.materials.append(mat)
    if ids is not None:data.polygons.foreach_set('material_index',np.asarray(ids,dtype=np.int32).ravel())
    if smooth:data.polygons.foreach_set('use_smooth',np.ones(len(data.polygons),dtype=np.bool_))
    data.update()
    return add(data,name) if create else data

def grid(name,X,Y,Z,mats,ids=None):
    rows,cols=Z.shape
    pts=np.stack(np.broadcast_arrays(X,Y,Z),axis=-1).astype(np.float32).reshape(-1,3)
    indices=np.arange(rows*cols,dtype=np.int32).reshape(rows,cols)[:-1,:-1].ravel()
    faces=np.column_stack((indices,indices+1,indices+1+cols,indices+cols))
    data=bpy.data.meshes.new(name)
    data.vertices.add(len(pts));data.vertices.foreach_set('co',pts.ravel())
    data.loops.add(faces.size);data.loops.foreach_set('vertex_index',faces.ravel())
    data.polygons.add(len(faces));data.polygons.foreach_set('loop_start',np.arange(len(faces),dtype=np.int32)*4)
    for mat in mats:data.materials.append(mat)
    if ids is not None:data.polygons.foreach_set('material_index',ids[:-1,:-1].astype(np.int32).ravel())
    data.polygons.foreach_set('use_smooth',np.ones(len(faces),dtype=np.bool_))
    data.update()
    return add(data,name)

def library(key,lod='LOD1'):
    with bpy.data.libraries.load(str(src/(key+'.blend')),link=False) as (available,dest):
        dest.objects=[n for n in available.objects if n.endswith(lod) and (key!='tree_small_02' or n==key+'_'+lod)]
    return [item for item in dest.objects if item and item.type=='MESH']

def clone(obj,x,y,z,scale,angle=None,tilt=0,ratio=1):
    if angle is None:angle=unif(0,tau)
    orient=(Matrix.Rotation(angle,3,'Z') @ Matrix.Rotation(tilt,3,'X') @ obj.rotation_euler.to_matrix()).to_euler()
    return add(obj.data,obj.name,(x,y,z),orient,(scale*obj.scale.x,scale*obj.scale.y,scale*ratio*obj.scale.z))

def render():
    bpy.context.view_layer.update()
    print('Objects:',len(bpy.data.objects),flush=True)
    if args.save:
        bpy.ops.file.pack_all()
        bpy.ops.wm.save_as_mainfile(filepath=str(out/(args.name+'.blend')),compress=True)
    if args.samples>0:bpy.ops.render.render(write_still=True)


# Stable sampleable height field. All placements refer to the identical bank function.
def smooth(v):
    v=np.clip(v,0,1)
    return v*v*(3-2*v)

def noise(x,y,scale,seed=0):
    x=x/scale+seed*5.13;y=y/scale+seed*7.91
    u,v=np.floor(x),np.floor(y)
    fx,fy=smooth(x-u),smooth(y-v)
    def h(a,b):
        z=np.sin(a*127.1+b*311.7)*43758.5453
        return z-np.floor(z)
    return (1-fy)*((1-fx)*h(u,v)+fx*h(u+1,v))+fy*((1-fx)*h(u,v+1)+fx*h(u+1,v+1))-.5

def bank(y):
    mid = np.interp(y, [0,6,11,17,24,33,44,57,80,105], [-2.5,-2.3,-1.5,.9,.2,-3.,4.5,3.,-2.,1.])
    mid+=-0.48*np.sin(y*.67-.92)+.125*np.sin(2.54*y)
    radius=3.03+.27*np.cos(.39*y)+.23*np.sin(.83*y)+.11*np.sin(2.54*y+.15)
    return mid,radius

def ground(x,y,with_data=False):
    mid,rad=bank(y)
    ripple=noise(x,y,.95)*.34+noise(x,y,.422,1)*.19+noise(x,y,.19,5)*.115+noise(x,y,.062,6)*.048
    dist=np.abs(x-mid)-rad+ripple*.86
    t=smooth((dist+.76)/2.92)
    dz=smooth((dist-3.5)/30)
    z0=-.23-.33*smooth(-.44*dist)+t*1.26
    slope=noise(x,y,16,5)*.73+noise(x,y,4.6,2)*.41
    # Old alluvial terraces, irregular soil banks and a shallow shelf of river stones.
    z=z0 + slope*(.26+.74*t)+ripple*(.41+.82*(1-smooth(np.abs(dist-.70))))+dz*(1.57+noise(x,y,13,9)*1.24)
    z+=smooth((y-59)/56)*(4.+noise(x,y,14,2)*3.1)+smooth((y-42)/9)*1.8*smooth((3.9-dist)/2.)
    return (z,dist,ripple) if with_data else z

def basin():
    print('Shaping the river and flood plain',flush=True)
    grass=textured('Meadow floor','grass_ground',2.42,(1.,1.53,.58),.047)
    soil=textured('Exposed bank','brown_mud_rocks_01',2.12,(1.4,1.08,.82),.11)
    bed=textured('River gravels','ganges_river_pebbles',2.27,(1.2,.99,.88),.077)
    farmland=textured('Alluvial soil','farm_soil',3.5,(1.5,1.2,.84),.08)
    detail=[1,1.32,1.8][args.quality]
    xs=np.unique(np.r_[np.linspace(0,10,int(260*detail)),np.linspace(10,24,118),np.linspace(24,102,160)])
    ys=np.unique(np.r_[np.linspace(3,22,int(472*detail)),np.linspace(22,48,181),np.linspace(48,125,120)])
    x,y=np.meshgrid(np.r_[-xs[:0:-1],xs],ys)
    z,d,v=ground(x,y,True)
    choice=np.where((d<.27)&(y<41),2,np.where((d<1.25+v)&(y<42),1,0))
    choice[(d>.47)&(d<1.4+v)&(noise(x,y,1.45,44)>.16)]=3
    grid('Stream cut, silty banks and pebble bed',x,y,z,[grass,soil,bed,farmland],choice)

def hill(x,y,k=0):
    z = noise(x,y,83,k)*.8
    z+=.57*(.5-np.abs(noise(x,y,51,9+k)))
    z+=.32*(.5-np.abs(noise(x,y,23,3+k)))
    z+=.15*(.5-np.abs(noise(x,y,11,11+k)))
    z+=.087*noise(x,y,4,11+k)+.04*noise(x,y,2,4*k)
    return z

def mountains():
    for i,(depth,height,soft,col,sunlit) in enumerate([
        (474,60,.68,'405563','78848d'),(310,27,.49,'415960','708577'),
        (166,12,.32,'354c39','69834d'),(103,5,.13,'42522e','8d9d3e')]):
        scale=(.50,.61,.88,1.0)[i]
        xs=np.linspace(-1.35*depth,1.35*depth,680+args.quality*150)
        ys=np.linspace(depth*.69,depth*1.72,197+args.quality*48)
        x,y=np.meshgrid(xs,ys)
        n=hill(x*scale,y*scale,4*i+1)
        envelope=smooth(1-np.abs(y-depth)*2.05/depth)
        z=-4 + envelope*(height+depth*(n*.104+.034*np.abs(x/depth)))
        z-=depth*.05*np.exp(-((x/depth+.57)**2)*6)
        m=material('Hazy ridgeline %d'%i,col)
        t=m.node_tree;sh=t.nodes.get('Principled BSDF')
        n=node(t,'TexNoise',-660,0,Scale=.25*(i+1),Detail=7.,Roughness=.65)
        tex=node(t,'TexCoord',-880,0)
        connect(t,tex.outputs['Object'],n.inputs['Vector'])
        ramp=node(t,'ValToRGB',-430,0)
        ramp.color_ramp.elements[0].position=.32;ramp.color_ramp.elements[0].color=rgba(col)
        ramp.color_ramp.elements[1].position=.69;ramp.color_ramp.elements[1].color=rgba(sunlit)
        connect(t,n.outputs[0],ramp.inputs[0]);connect(t,ramp.outputs[0],sh.inputs[0])
        mix=node(t,'MixShader',285,90)
        scatter=node(t,'Emission',48,-94,Color=rgba('a6c6df'),Strength=.69)
        mix.inputs[0].default_value=soft
        connect(t,sh.outputs[0],mix.inputs[1]);connect(t,scatter.outputs[0],mix.inputs[2])
        connect(t,mix.outputs[0],t.nodes.get('Material Output').inputs[0])
        grid('Fold mountains / %d'%i,x,y,z,[m])
        if i==3:
            for j in range(360):
                cx=unif(-78,78);cy=unif(89,119)
                iy=np.abs(ys-cy).argmin();ix=np.abs(xs-cx).argmin()
                ht=z[iy,ix]
                if ht>2.6 and ht>ground(cx,cy)-1:
                    clone(tree,cx,cy,ht-.82,unif(.54,1.46),ratio=unif(.73,1.05))

def stream():
    # Bed and surface are separate. The surface is deformed in metres.
    m=material('Spring water','7aa5a2',.033)
    t=m.node_tree;sh=t.nodes.get('Principled BSDF')
    sh.inputs['IOR'].default_value=1.333
    sh.inputs['Transmission Weight'].default_value=.912
    tex=node(t,'TexCoord',-1170,70)
    coord=node(t,'Mapping',-961,70);coord.name='Current'
    coord.inputs['Scale'].default_value=(.61,1.48,1)
    connect(t,tex.outputs['Object'],coord.inputs[0])
    for i,(scale,bump,st) in enumerate([(2.24,.027,.68),(14,.006,.54),(39,.0018,.48)]):
        waves=node(t,'TexNoise',-730,-i*342,Scale=scale,Detail=2.1,Roughness=.52,Distortion=.19)
        connect(t,coord.outputs[0],waves.inputs['Vector'])
        b=node(t,'Bump',-493+120*i,-i*346,Distance=bump,Strength=st)
        connect(t,waves.outputs[0],b.inputs['Height'])
        if i:connect(t,prev,b.inputs['Normal'])
        prev=b.outputs[0]
    connect(t,prev,sh.inputs['Normal'])
    X,Y=np.meshgrid(np.linspace(-5.2,5.2,225),np.linspace(3,73,1401))
    mid,rad=bank(Y)
    z=.004*np.sin(X*5.+16*Y+2*np.sin(Y*3+X*3.2))+.0028*np.sin(X*11-Y*21)+.015*noise(X,Y,.49,9)
    grid('Flow surface',mid+X,Y,z,[m])

def woodland():
    print('Planting trees',flush=True)
    for cx,cy,sz,cnt,radius in [
        (12.3,15.4,1.23,3,.52),(-21,22,.86,3,1.25),
        (21.1,32.1,.91,5,2.4),(-7,33,.54,2,1.9),(-30,40,.64,4,2.7),
        (8.3,35.5,.64,4,1.4),(25.3,42,1.01,7,3.9),(-18.5,58,.84,6,3.3)]:
        for j in range(cnt):
            x,y=cx+unif(-radius,radius),cy+unif(-radius,radius)
            z,d,_=ground(x,y,True)
            if d>1.:clone(tree,x,y,z-.18,sz*unif(.64,1.29),ratio=unif(.72,1.17))
    for j in range(190):
        x,y=unif(-58,58),unif(65,95)
        z,d,_=ground(x,y,True)
        if d>1.0:clone(tree,x,y,z-.45,unif(.55,1.28),ratio=unif(.66,1.2))

def rockbed():
    rocks=library('rock_moss_set_02','')
    for side in [-1,1]:
        y=rng.uniform(4,6)
        while y<35:
            mid,rad=bank(y)
            x=mid+side*(rad+unif(-.84,.69))
            size=unif(.04,.46)
            for j in range(rng.randint(2,10)):
                x1=x+rng.gauss(0,size*1.8);y1=y+rng.gauss(0,size*1.8)
                s=size*(1.28 if j==0 else unif(.07,.71))
                clone(pick(rocks),x1,y1,ground(x1,y1)-.08*s,s,tilt=unif(-.6,.6),ratio=unif(.74,1.4))
            y+=unif(.26,1.25)
    for j in range(15):
        x,y=unif(-2.25,1.65),unif(11,20)
        x+=bank(y)[0];s=unif(.09,.6)
        clone(pick(rocks),x,y,-s*unif(.15,.49),s,tilt=unif(-.35,.35))


# Instrument hardware. Dimensions in metres in a local, right-handed frame.
def box(label,at,size,mat,bevel=0,rot=None,parent=None):
    x,y,z=(v*.5 for v in size)
    faces=[(0,3,2,1),(4,5,6,7),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7)]
    o=mesh(label,[(-x,-y,-z),(x,-y,-z),(x,y,-z),(-x,y,-z),(-x,-y,z),(x,-y,z),(x,y,z),(-x,y,z)],faces,[mat])
    o.location=at
    if rot is not None:o.rotation_euler=rot
    o.parent=parent
    if bevel:
        b=o.modifiers.new('Milled edge','BEVEL')
        b.width=bevel;b.segments=3;b.harden_normals=True
    return o

def pole(label,a,b,r,mat,count=20,parent=None,r2=None):
    v=Vector(b)-Vector(a)
    h=v.length
    pts=[(rad*cos(tau*i/count),rad*sin(tau*i/count),z) for z,rad in [(0,r),(h,r if r2 is None else r2)] for i in range(count)]
    faces=[(i,(i+1)%count,(i+1)%count+count,i+count) for i in range(count)]
    faces.extend([tuple(range(count-1,-1,-1)),tuple(range(count,2*count))])
    o=mesh(label,pts,faces,[mat],smooth=True)
    o.data.polygons[-1].use_smooth=False;o.data.polygons[-2].use_smooth=False
    o.location=a;o.rotation_euler=v.to_track_quat('Z','Y').to_euler()
    o.parent=parent
    return o

def cable(label,pts,r,mat,parent=None):
    path=bpy.data.curves.new(label,'CURVE')
    path.dimensions='3D';path.resolution_u=12;path.bevel_depth=r;path.bevel_resolution=3
    path.materials.append(mat)
    s=path.splines.new('BEZIER');s.bezier_points.add(len(pts)-1)
    for p,v in zip(s.bezier_points,pts):
        p.co=v;p.handle_left_type=p.handle_right_type='AUTO'
    o=add(path,label)
    o.parent=parent
    return o

def weather_station():
    global collection
    previous=collection
    structure=bpy.data.collections.new('Station / solar, wind & soil')
    collection=structure
    steel=material('Brushed aluminium','c6cccf',.32,.67)
    grey=material('Weatherproof aluminium','899197',.39,.72)
    white=material('UV resistant powder coat','fcfcf5',.37,.13)
    stone=material('Concrete','c8bfac',.87)
    dark=material('Anodised aluminium','343739',.37,.55)
    vinyl=material('Rubber seals','1b1f20',.58)
    yellow=material('High visibility collar','f1a423',.48)
    blue=material('Photovoltaic backing','192933',.32,.23)
    silicon=[material('Silicon %s'%c,c,.26,.32) for c in ['203952','263e56','1e3246','29435e']]
    red=material('Vane fin','e56529',.55,.13)
    # Anchor plate, threaded foundation rods, grounding wire and weatherproof pedestal.
    box('Poured pad',(0,0,.006),(.53,.49,.22),stone,.021)
    box('Bolted plate',(0,0,.131),(.294,.272,.028),grey,.011)
    pole('Mast',(0,0,.135),(0,0,2.67),.053,steel,32,r2=.039)
    pole('Mast socket',(0,0,.135),(0,0,.32),.069,grey,32)
    for i in [-1,1]:
        for j in [-1,1]:
            pole('Hexagonal nut',(i*.114,j*.102,.144),(i*.114,j*.102,.163),.019,steel,6)
            pole('Anchor bolt',(i*.114,j*.102,.163),(i*.114,j*.102,.177),.012,dark,12)
            pole('Base support',(i*.112,j*.103,.154),(0,0,.346),.011,steel)
    for h in [.342,.41,.58,1.65,2.05,2.57]:
        pole('Compression ring',(0,0,h),(0,0,h+.042),.057,grey,32)
    for h in [.36,.55]:
        pole('Reflective tape',(0,0,h),(0,0,h+.112),.054,yellow,32)
    # A gasketed enclosure with side latches, a shield and four sealed cable glands.
    for h in [.93,1.35]:
        box('Spreader',(0,-.049,h),(.364,.045,.05),grey,.003)
    box('Logger enclosure',(0,-.177,1.141),(.511,.251,.598),white,.026)
    box('Seal',(0,-.302,1.141),(.498,.016,.587),vinyl,.006)
    box('Access door',(0,-.328,1.141),(.51,.051,.596),white,.017)
    box('Rain lip',(0,-.197,1.450),(.565,.357,.032),steel,.009,(.051,0,0))
    for h in [.95,1.32]:
        box('Piano hinge',(-.257,-.296,h),(.022,.062,.097),steel,.005)
        box('Latch',(.256,-.298,h),(.034,.093,.069),grey,.006)
    for x in (-.178,-.086,.04,.138):
        pole('Gland',(x,-.215,.811),(x,-.215,.865),.021,grey,8)
        pole('Gland seal',(x,-.215,.792),(x,-.215,.824),.017,vinyl)
    box('Inspection glass',(-.066,-.356,1.276),(.247,.017,.098),dark,.007)
    box('LCD',(-.087,-.366,1.276),(.164,.005,.067),material('LCD','849985',.28),.002)
    box('Status strip',(.164,-.359,1.275),(.039,.012,.1),grey,.002)
    for h,mat in [(1.295,yellow),(1.26,vinyl)]:
        pole('Indicator',(.164,-.365,h),(.164,-.38,h),.011,mat,14)
    for j in range(6):
        box('Weather vent',(.13,-.356,.94+j*.021),(.121,.015,.01),grey,.002)
    # The water/soil mark is relief, not a painted text label.
    for j,mat in enumerate([yellow,grey,grey]):
        cable('Waves',[(-.194+i*.01,-.356,1.01-j*.023+.006*sin(i*.5)) for i in range(14)],.006,mat)
    for x,side,dist in [(-.178,-1,.67),(-.086,-1,.46),(.04,1,.28),(.138,1,.57)]:
        cable('Flexible conduit',[(x,-.215,.804),(x,-.215,.744),(x*.31,-.077,.57),(side*.058,-.064,.27),(side*.19,-.075,.15),(side*dist,-.12,-.08)],.009,vinyl)
    cable('Panel line',[(.07,.11,2.37),(.129,.152,2.15),(.067,.125,1.74),(.055,.063,1.011),(.154,.113,.693),(.145,-.143,.67),(.138,-.21,.806)],.009,vinyl)
    # A tilted framed module with individual cropped cells and silver bus bars.
    hinge=add(None,'Solar hinge',(0,-.185,2.24),(radians(40),0,radians(-8)))
    box('Solar frame',(0,0,0),(1.01,.713,.048),steel,.008,parent=hinge)
    box('Back sheet',(0,0,.025),(.978,.675,.009),blue,.003,parent=hinge)
    for j in range(6):
        for i in range(9):
            x=-.428+i*.107;y=-.265+j*.106;d=.0522;b=.0055
            pts=[(x+u,y+v,.031) for u,v in [(-d+b,-d),(d-b,-d),(d,-d+b),(d,d-b),(d-b,d),(-d+b,d),(-d,d-b),(-d,-d+b)]]
            mesh('Mono cell',pts,[tuple(range(8))],[pick(silicon)]).parent=hinge
    for i in range(10):
        box('Collector',(-.4815+.107*i,0,.0325),(.0026,.639,.0015),steel,parent=hinge)
    for j in range(7):
        box('Busbar',(0,-.318+.106*j,.032),(.962,.0032,.0014),steel,parent=hinge)
    for s in [-1,1]:
        pole('PV brace',(0,.01,1.89),(s*.26,-.244,2.15),.022,grey)
        pole('PV brace',(0,.01,2.4),(s*.27,-.244,2.15),.017,grey)
    # Stevenson shield and collecting funnel, spaced off the mast.
    pole('Instrument arm',(-.586,0,1.722),(.558,0,1.722),.023,steel)
    pole('Instrument arm brace',(-.407,0,1.713),(0,0,1.526),.012,grey)
    pole('Instrument arm brace',(.417,0,1.713),(0,0,1.526),.012,grey)
    pole('Shield core',(-.505,0,1.43),(-.505,0,1.765),.066,grey)
    for i in range(10):
        level=1.452+i*.028
        pole('Louvred shield',(-.505,0,level),(-.505,0,level+.019),.131,white,32,r2=.098)
    pole('Shield top',(-.505,0,1.736),(-.505,0,1.763),.14,white,32,r2=.112)
    cable('Sensor lead',[(-.50,0,1.46),(-.502,0,1.38),(-.284,0,1.5),(-.08,0,1.67),(0,.083,1.41)],.008,vinyl)
    pole('Gauge mount',(.502,0,1.71),(.502,0,1.786),.064,grey)
    pole('Tipping bucket gauge',(.502,0,1.78),(.502,0,2.021),.095,white,40,r2=.106)
    pole('Funnel rim',(.502,0,2.021),(.502,0,2.037),.109,steel,40)
    pole('Funnel opening',(.502,0,2.036),(.502,0,2.039),.102,vinyl,40)
    pole('Communications aerial',(.198,-.122,1.451),(.198,-.122,1.83),.012,vinyl,12,r2=.008)
    # Rotating cup assembly and balanced vane.
    pole('Wind crossbar',(-.59,0,2.69),(.57,0,2.69),.022,grey)
    pole('Wind clamp',(0,0,2.631),(0,0,2.738),.048,white)
    for x in [-.55,.55]:
        pole('Wind bearing',(x,0,2.68),(x,0,2.918),.029,steel)
        pole('Wind housing',(x,0,2.74),(x,0,2.856),.053,white,24,r2=.044)
    pole('Anemometer hub',(-.55,0,2.875),(-.55,0,2.954),.038,dark)
    rotor=add(None,'Cup rotor',(-.55,0,2.92))
    for i in range(3):
        rot=add(None,'Cup mount',(0,0,0),(0,0,.56+tau/3*i));rot.parent=rotor
        pole('Cup stem',(0,0,0),(.169,0,0),.009,dark,parent=rot)
        pts=[];faces=[]
        for j in range(9):
            r=.067*cos(j/8*pi/2);v=-.067*sin(j/8*pi/2)
            for k in range(24):
                u=k/24*tau;pts.append((.222+r*sin(u),v,r*cos(u)))
                if j>0:
                    p=j*24+k;q=j*24+(k+1)%24
                    faces.append((p-24,q-24,q,p))
        cup=mesh('Wind cup',pts,faces,[dark],smooth=True)
        cup.parent=rot
        cup.modifiers.new('Cup thickness','SOLIDIFY').thickness=.003
    vane=add(None,'Vane pivot',(.55,0,2.925),(0,0,.15))
    pole('Arrow shaft',(-.27,0,0),(.25,0,0),.011,dark,parent=vane)
    pole('Nose weight',(-.32,0,0),(-.235,0,0),.01,red,parent=vane,r2=.032)
    flag=mesh('Fin',[(.102,0,0),(.25,0,-.091),(.25,0,.107),(.153,0,.047)],[(0,1,2,3)],[red])
    flag.parent=vane;flag.modifiers.new('Sheet','SOLIDIFY').thickness=.005
    collection=previous
    return structure

mounts=[(3.96,10.1,radians(12.114),1.34),(-6.67,15.82,.26,1.04),(3.13,30.8,-.33,1.09)]

def place_hardware():
    instrument=weather_station()
    targets=[]
    from bpy_extras.object_utils import world_to_camera_view
    bpy.context.view_layer.update()
    for i,(x,y,a,size) in enumerate(mounts):
        z=ground(x,y)-.064
        print('Mount',x,y,z,bank(y))
        stand=add(None,'Station %02d'%(i+1),(x,y,z),(0,0,a),(size,size,size))
        stand.instance_type='COLLECTION';stand.instance_collection=instrument
        p=world_to_camera_view(scene,cam,Vector((x,y,z+1.15*size)))
        targets.append([round(p.x*100,3),round((1-p.y)*100,3)])
    print('Station overlay',targets,flush=True)
    (out/(args.name+'-anchors.json')).write_text(json.dumps(targets))


def grass_material():
    m=material('Meadow | translucent blade tips','90af4b')
    t=m.node_tree;sh=t.nodes.get('Principled BSDF')
    vertex=node(t,'Attribute',-495,0);vertex.attribute_name='chlorophyll'
    connect(t,vertex.outputs[0],sh.inputs[0])
    sh.inputs['Specular IOR Level'].default_value=.2
    thin=node(t,'BsdfTranslucent',-156,-418);connect(t,vertex.outputs[0],thin.inputs[0])
    mix=node(t,'MixShader',290,115);mix.inputs[0].default_value=.48
    connect(t,sh.outputs[0],mix.inputs[1]);connect(t,thin.outputs[0],mix.inputs[2])
    connect(t,mix.outputs[0],t.nodes.get('Material Output').inputs[0])
    return m

def tuft(style,mat):
    # Irregular clumps of bent ribbons with dark sheaths, sunlit tapered tips & awns.
    verts=[];faces=[];colors=[]
    density=[.7,1,1.23][args.quality]
    palette=[['869f29','89ac31','71992b','b7c545','829422','bcb841'],['9cb129','b9c73f','bad665','dbce56','a4bd41','ccbd38'],['6c941d','82ac2b','548427','8ab52c','aab344','b6c243'],['c6b948','ddc467','d4da5f','c3b14e','d9d673','a1b33a'],['497520','6c901a','64851e','94b82d','809f21','b8b844']][style]
    n=int((156 if style!=4 else 89)*density)
    for i in range(n):
        a=rand()*tau;r=sqrt(rand())*.252
        x0,y0=r*cos(a),r*sin(a)
        k=unif(.58,1.22)
        h=(.34 if style==4 else .169)*k*(1-.5*r)
        w=unif(.0025,.008)*(1.28 if style==4 else 1)
        c=np.array(rgba(pick(palette))[:3])*unif(.58,1.12)
        wind=unif(.04,.29);bend=unif(.16,1.24)
        direction=a+unif(-1.98,1.98);theta=unif(-2,2);twist=unif(-.89,.85)
        level=4 if style==4 else 3
        for j in range(level+1):
            t=j/level
            d=h*bend*(.22*t+.78*t*t)
            x=x0+cos(direction)*d+h*t*wind
            y=y0+sin(direction)*d
            z=h*(t-.36*bend*t**3)-.024
            dx,dy=w*(1-t**1.85)*cos(theta+t*twist),w*(1-t**1.85)*sin(theta+t*twist)
            f=tuple((.058+.942*t**.63)*c)+(1.,)
            index=len(verts)
            if j==level:
                verts.append((x,y,z));colors.append(f);faces.append((index-2,index-1,index))
            else:
                verts.extend([(x-dx,y-dy,z),(x+dx,y+dy,z)])
                colors.extend([f,f])
                if j:faces.append((index-2,index-1,index+1,index))
    data=mesh('Tuft %d'%style,verts,faces,[mat],smooth=True,create=False)
    att=data.color_attributes.new('chlorophyll','FLOAT_COLOR','POINT')
    att.data.foreach_set('color',np.asarray(colors,dtype=np.float32).ravel())
    return data

def spike(mat):
    # Grasses in flower. Individual grain pairs on a tapered rachis.
    verts=[];faces=[]
    for k in range(6):
        cx=unif(-.19,.19);cy=unif(-.19,.19);h=unif(.24,.49);bend=unif(-.14,.23)
        def segment(a,b,w):
            for dx,dy in ((0,w),(w,0)):
                i=len(verts)
                verts.extend([(a[0]-dx,a[1]-dy,a[2]),(a[0]+dx,a[1]+dy,a[2]),(b[0]+dx*.35,b[1]+dy*.35,b[2]),(b[0]-dx*.35,b[1]-dy*.35,b[2])])
                faces.append((i,i+1,i+2,i+3))
        def stem(f):return (cx+bend*f*f,cy+.06*f,h*f)
        for i in range(6):segment(stem(i/6),stem((i+1)/6),.0017)
        for i in range(26):
            t=.78+i*.008
            x,y,z=stem(t+.041)
            segment(stem(t),(x+.012*sin(i*2.47),y+.012*cos(i*2.47),z),.003)
    return mesh('Seed heads',verts,faces,[mat],create=False)

def scatter():
    print('Sowing the floodplain',flush=True)
    mat=grass_material()
    clumps=[[tuft(i,mat) for j in range(5)] for i in range(5)]
    seed_heads=[spike(material('Golden ears',c,.65,0,.11)) for c in ['ddb961','dec474','e4d499','a5b24e']]
    weeds=library('shrub_02','LOD1')+library('shrub_04','LOD1')
    flowers=[library(f,'LOD1') for f in ['flower_ursinia','flower_stinkkruid']]
    # More detail near the lens. Roots and tufts follow the local bank slope.
    gen=np.random.default_rng(2655)
    for start,end,spacing in [(4,16,.252),(16,25,.40),(25,42,.68),(42,59,1.12)]:
        X,Y=np.meshgrid(np.arange(-end*.85,end*.85,spacing),np.arange(start,end,spacing))
        X+=gen.uniform(-spacing*.47,spacing*.47,X.shape)
        Y+=gen.uniform(-spacing*.47,spacing*.47,Y.shape)
        Z,D,R=ground(X,Y,True)
        mask=(np.abs(X)<Y*.83+.67)&(D+gen.normal(.0,.23,X.shape)>.93)
        mask&=(D>1.1)|(Z>.08)
        A=(ground(X+.075,Y)-ground(X-.075,Y))/.15
        B=(ground(X,Y+.075)-ground(X,Y-.075))/.15
        patch=noise(X,Y,2.7,81)+noise(X,Y,.63,33)*.43+noise(X,Y,8.72,4)*.73
        for x,y,z,d,v,a,b,w in zip(*[k[mask] for k in [X,Y,Z,D,R,A,B,patch]]):
            if any((x-p)**2+(y-q)**2<.102 for p,q,_,_ in mounts):continue
            ang=rand()*tau
            style=2 if w<-.16 else 0 if w<.15 else 1 if w<.34 else 3
            if d<1.57 and rand()<.63:style=4
            xy=unif(.84,1.41)*spacing/.25
            size=unif(.61,1.39)*(1.12-w*.44)*xy**.46
            ori=(Matrix.Rotation(-math.atan(a)*.76,3,'Y') @ Matrix.Rotation(math.atan(b)*.76,3,'X') @ Matrix.Rotation(ang,3,'Z')).to_euler()
            add(pick(clumps[style]),'Grass',(x,y,z-.01),ori,(xy,xy,size))
            if w>.125 and rand()<.25:add(pick(seed_heads),'Poa',(x,y,z),ori,(xy,xy,size*.87))
            if d>1.25 and rand()<(.079 if w<-.1 else .018) and y<20:
                flowers_here=pick(flowers)
                for j in range(rng.randint(2,6)):
                    f=pick(flowers_here)
                    clone(f,x+unif(-.24,.24),y+unif(-.24,.24),z+.023,unif(.88,1.9),ratio=1.39)
            if d<2.0 and rand()<.14:
                plant=pick(weeds)
                clone(plant,x,y,z-.075,unif(.25,.59)/max(.27,plant.dimensions.z),ratio=unif(.72,1.23))
            elif w<-.23 and rand()<.068:
                plant=pick(weeds);clone(plant,x,y,z-.021,unif(.16,.43)/max(.27,plant.dimensions.z))
    for i in range(252):
        y=unif(9,37);mid,rad=bank(y)
        x=mid+pick([-1,1])*(rad+unif(-.24,1.26))
        plant=pick(weeds)
        z=ground(x,y)
        clone(plant,x,y,z-.079,unif(.12,.61)/max(.27,plant.dimensions.z))
    print('Sowing complete',flush=True)


def waterside():
    # Close riparian vegetation: arching sedge blades, bronze flower heads and round stems.
    reed=[material('Reed blade',c,.54) for c in ('83a042','a7bb4d','718d32','b4b762','bd9b4f')]
    heads=material('Typha | velvet','875421',.95)
    for side,y0,n in [(-1,11.9,18),(-1,14.5,13),(1,11.2,26),(1,14.55,22),(-1,21.4,18),(1,22.5,14)]:
        for i in range(n):
            y=y0+unif(-.62,.62)
            mid,rad=bank(y);x=mid+side*(rad+unif(-.11,.65));z=ground(x,y)-.06
            if z<-.24: continue
            k=unif(.42,1.13)
            if i%4==1:
                dx=unif(-.1,.1);top=z+.92*k
                pole('Rush stem',(x,y,z),(x+dx,y,top),.005,pick(reed),8)
                pole('Seed head',(x+dx,y,top),(x+dx*1.17,y,top+.142*k),.014,heads,12,r2=.012)
            verts=[];faces=[];ids=[]
            for j in range(13):
                a=unif(0,tau);length=k*unif(.36,.97);bend=unif(.07,1.24);w=unif(.005,.023)
                col=rng.randrange(len(reed))
                for q in range(9):
                    t=q/8;d=(.04+.6*bend*t*t)*length
                    centre=(x+cos(a)*d+.08*t,y+sin(a)*d,z+length*(t-bend*.7*t**3))
                    width=w*(1-.97*t*t);p=len(verts)
                    for edge in [-1,0,1]:
                        verts.append((centre[0]-edge*width*sin(a),centre[1]+edge*width*cos(a),centre[2]+(.36*width if edge==0 else 0)))
                    if q:
                        faces.extend([(p-3,p-2,p+1,p),(p-2,p-1,p+2,p+1)]);ids.extend([col,col])
            mesh('Carex | folded leaves',verts,faces,reed,ids,smooth=True)
    # High water washes fine material out of the cut, exposing clusters of pebbles.
    cobbles=library('rock_moss_set_02','')
    for i in range(124):
        side=pick([-1,1]);y0=unif(9.2,23);mid,rad=bank(y0)
        x0=mid+side*(rad+unif(-.19,.86))
        for j in range(13):
            x=x0+rng.gauss(0,.2);y=y0+rng.gauss(0,.34);r=unif(.012,.11)**1.14
            clone(pick(cobbles),x,y,ground(x,y)-r*.17,r,tilt=unif(-.8,.8),ratio=unif(.56,1.08))


def field_camera():
    if args.view=='instrument':
        obj=camera((1.34,4.04,2.71),0,43)
        obj.rotation_euler=(Vector((3.93,10.1,2.71))-obj.location).to_track_quat('-Z','Y').to_euler()
        scene.render.resolution_y=round(args.width*.87)
        obj.data.dof.use_dof=True;obj.data.dof.focus_distance=6.44;obj.data.dof.aperture_fstop=3.2
        return obj
    return camera((0,0,3.26),-.4,23.4)


def water_matte():
    # Object pass (not a blue threshold): the islands, reeds and rocks stay fixed.
    bpy.data.objects['Flow surface'].pass_index=1
    layer=bpy.context.view_layer
    layer.use_pass_object_index=True
    scene.use_nodes=True
    nt=scene.node_tree
    passes=nt.nodes.get('Render Layers')
    save=nt.nodes.new('CompositorNodeOutputFile');save.location=(440,-420)
    save.base_path=str(out); save.file_slots[0].path=args.name+'-water-'
    save.format.file_format='PNG';save.format.color_mode='BW'
    nt.links.new(passes.outputs['IndexOB'],save.inputs[0])


if __name__=='__main__':
    daylight(strength=.86,sunpower=4.1)
    cam=field_camera()
    tree=library('tree_small_02','LOD1')[0]
    collection=group('Mountains');mountains()
    collection=group('Alluvium');basin();stream();rockbed()
    collection=group('Canopy');woodland()
    collection=group('Monitoring instruments');place_hardware()
    collection=group('Meadow, wildflowers & reeds');scatter()
    collection=group('Waterline');waterside()
    if args.mask:water_matte()
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type=='VIEW_3D':
                view=area.spaces.active
                view.region_3d.view_perspective='CAMERA'
                view.region_3d.view_camera_zoom=8
                view.shading.color_type='MATERIAL'
                view.overlay.show_overlays=False
    render()

