"""Soil, roots and a four-rod probe, in a cut-away bank. Use the valley.py arguments."""
import runpy
from pathlib import Path

field = runpy.run_path(str(Path(__file__).with_name('valley.py')))
globals().update({k:v for k,v in field.items() if not k.startswith('__')})
scene.render.film_transparent = True
scene.render.image_settings.color_mode = 'RGBA'
scene.render.resolution_y = round(args.width*.785)
daylight(strength=1.04, sunpower=3.78)
cam = camera((2.8,-7.8,2.85))
cam.data.type='ORTHO'; cam.data.ortho_scale=3.22
cam.rotation_euler=(Vector((0,0,-.195))-cam.location).to_track_quat('-Z','Y').to_euler()


def use(name):
    add.__globals__['collection'] = group(name)


def dirt(name, tex, scale, tint, bump):
    mat=textured(name,tex,scale,tint,bump)
    for n in mat.node_tree.nodes:
        if n.type=='TEX_IMAGE':
            n.projection='BOX';n.projection_blend=.22
    return mat


use('A / B / C horizons')
soils=[dirt('Humus','farm_soil',1.6,(.67,.6,.53),.054),
       dirt('Weathered loam','brown_mud_rocks_01',1.66,(1.68,1.21,.87),.067),
       dirt('Iron-rich clay','farm_soil',2.9,(2.37,1.29,.74),.034),
       dirt('Gravel parent rock','brown_mud_rocks_01',2.4,(1.28,1.25,1.13),.038)]
soil_top=dirt('Sod','grass_ground',1.28,(1.14,1.24,.51),.038)

def turf(x,y):
    return .218+noise(x,y,.48,7)*.084+noise(x,y,.15,2)*.038+noise(x,y,.06,6)*.021


def edge(u,v):
    return noise(u,v,.13,3)*.032+noise(u,v,.051,2)*.019+noise(u,v,.015,9)*.012+noise(u,v,.006,5)*.01


for j in range(4):
    a,b=(1.074,.754) if j%2==0 else (.754,1.074)
    u,t=np.meshgrid(np.linspace(-a,a,433),np.linspace(-.97,0,239))
    v=t+(.97+t)*turf(u,j)/.97
    v+=smooth((-t-.84)*10)*noise(u,t,.05,j)*.034
    d=edge(u,v)*smooth((a-np.abs(u))/.022)
    x,y=[(u,-b-d),(b+d,u),(-u,b+d),(-b-d,-u)][j]
    top=turf(x,y)
    v=t+(.97+t)*top/.97+smooth((-t-.84)*10)*noise(u,t,.05,j)*.024
    band=v+noise(x+y,v,.5,5)*.122+noise(x+y,v,.126,9)*.065+noise(x+y,v,.02,2)*.028
    idx=np.where(band>.016,0,np.where(band>-.29,1,np.where(band>-.66,2,3)))
    grid('Cut face %d'%j,x,y,v,soils,idx)

x,y=np.meshgrid(np.linspace(-1.076,1.076,261),np.linspace(-.756,.756,191))
grid('Turf',x,y,turf(x,y),[soil_top])
box('Base',(0,0,-.95),(2.14,1.50,.039),soils[-1],.016)
use('River pebbles, sand and soil aggregates')
rocks=library('rock_moss_set_02','')
for i in range(1970):
    u=unif(-1,1);z=unif(-.945,.18)
    size=(.005+rand()**5*(.096 if z<-.63 else .044))
    if rand()<.76:
        x,y=u*1.045,-.75+size*.21
    else:
        x,y=1.072-size*.28,u*.731
    clone(pick(rocks), x,y,z,size,tilt=unif(-.56,.56),ratio=unif(.36,.95))

use('Branching grass roots')
roots=[material('Fine root',c,.85) for c in ('b39a68','e6cc91','91734d','b88139','c5a072')]

def root(x,y,z,reach,dx,r,mat,level):
    pts=[]
    for j in range(10):
        x=max(-1.07,min(1.07,x+dx+unif(-.016,.016)*reach**.32))
        z-=reach/10
        pts.append((x,y+unif(-.006,.006),z))
        if level and rand()<.34:
            root(x,y,z,reach*unif(.11,.45),dx+unif(-.009,.009),r*.49,mat,level-1)
    o=cable('Fine root',pts,r,mat)
    for j,bp in enumerate(o.data.splines[0].bezier_points):bp.radius=max(.04,1-j/9)

for j in range(196):
    x=unif(-1.035,1.035)
    root(x,-.756,.2,unif(.08,.33)+.41*rand()**12,unif(-.009,.009),unif(.001,.0043),pick(roots),2)

use('Meadow')
mat=grass_material()
clumps = [[tuft(i,mat) for j in range(6)] for i in range(4)]
spikes = [spike(material('Ears',c)) for c in ('cdb364','c0b463','dabb70')]
flowers=library('flower_ursinia','LOD1')+library('flower_stinkkruid','LOD1')
for i in range(640):
    x=unif(-1.015,1.015);y=unif(-.72,.72);z=turf(x,y)
    v=noise(x,y,.27,46);style=2 if v<-.16 else 0 if v<.12 else 1 if v<.32 else 3
    scale=unif(.43,1.16)*(.66+y*.4-v*.4)
    add(pick(clumps[style]),'Bent blades',(x,y,z-.008),(0,0,unif(0,tau)),(.24,.24,scale))
    if rand()<.18:add(pick(spikes),'Awn',(x,y,z),(0,0,unif(0,tau)),(.27,.27,scale*.71))
    if rand()<.047 and y>-.31:
        f=pick(flowers)
        clone(f,x,y,z,unif(.1,.23)/max(.02,f.dimensions.z))

use('Probe / four stainless electrodes')
honey=material('Injection moulded ASA','f6a626',.34,.09)
dark=material('Thermoplastic jacket','242528',.47)
steel=material('Nickel plated connectors','dee0de',.27,.85)
face=material('Front seal','444439',.37,.34)
label=material('Nameplate','f8f3da',.4,.21)
for j in range(4):
    z=-.158-j*.084
    pole('Electrode insulator',(-.156,-.826,z),(-.062,-.826,z),.031,dark,28)
    pole('Metal collar',(-.084,-.826,z),(-.044,-.826,z),.026,steel,28)
    pole('316L sensor',(-.047,-.826,z),(.512,-.826,z),.0165,steel,32)
    pole('Probe tip',(.512,-.826,z),(.586,-.826,z),.0165,steel,32,r2=.0007)
box('Seal band',(-.321,-.833,-.284),(.464,.173,.396),dark,.035)
box('Probe housing',(-.316,-.847,-.284),(.442,.184,.381),honey,.029)
box('Face plate',(-.32,-.939,-.284),(.361,.007,.234),face,.008)
box('Ceramic tag',(-.32,-.943,-.284),(.31,.008,.173),label,.009)
for i in range(3):
    cable('Embossed strata',[(-.414+j*.019,-.951,-.247-.037*i+.013*sin(j*.67+i*.2)) for j in range(11)],.008,face)
for x in [-.491,-.15]:
    for z in [-.137,-.431]:
        pole('Hex screw',(x,-.938,z),(x,-.953,z),.0145,steel,6)
        box('Slot',(x,-.954,z),(.016,.002,.003),dark)
for i,r in enumerate([.059,.055,.041,.038,.033,.03]):
    pole('Waterproof gland',(-.54-.022*i,-.826,-.284),(-.562-.022*i,-.826,-.284),r,steel if i<2 else dark,12)
cable('Instrument cable',[(-.66,-.826,-.284),(-.827,-.818,-.244),(-.846,-.816,-.074),(-.766,-.789,.216),(-.695,-.558,.36),(-.574,-.263,.31),(-.549,-.12,.21)],.022,dark)
render()
