"""Package the Cycles landscape and a masked, four-second river loop for the dashboard.
Run with Python (Pillow, numpy, imageio-ffmpeg) after current.py and the instrument view.
"""
from pathlib import Path
import subprocess
import numpy as np
from PIL import Image, ImageFilter, ImageEnhance
import imageio_ffmpeg

root = Path(__file__).resolve().parents[2]
src = root / '.field-work' / 'renders'
art = root / 'lib' / 'art'


def grade(image):
    # Lift the shady grass without losing the blue sky or silver highlights.
    image = ImageEnhance.Color(image.convert('RGB')).enhance(.91)
    curve = [min(255, round(255 * (i/255)**.84 * 1.055)) for i in range(256)]
    return image.point(curve * 3)


def pack(name, output, size=None):
    img = grade(Image.open(src / (name + '.png')))
    if size:
        img.thumbnail(size, Image.Resampling.LANCZOS)
    img = img.filter(ImageFilter.UnsharpMask(1.1, 36, 3))
    img.save(art / (output + '.webp'), quality=89, method=6)


pack('meander', 'river-bank')
pack('portrait', 'river-bank-mobile')
if (src/'instrument.png').exists():
    pack('instrument', 'instrument')
if (src/'soil-profile.png').exists():
    soil=Image.open(src/'soil-profile.png')
    result=grade(soil)
    result.putalpha(soil.getchannel('A'))
    x,y,x1,y1=result.getbbox()
    result.crop((x-24,y-24,x1+24,y1+24)).save(art/'soil-profile.webp',quality=91,method=6)

# Cycles crops to integer pixels. Pull the matching half-size region from the ID pass.
size = (980, 400)
mask = Image.open(src / 'meander-water-0001.png').convert('L').resize((1960,800),Image.Resampling.LANCZOS)
mask = mask.crop((367,400,1347,800)).filter(ImageFilter.MinFilter(5)).filter(ImageFilter.GaussianBlur(1.35))
matte = Image.new('LA',size, (255,0));matte.putalpha(mask)
matte.save(art / 'river-mask.png', optimize=True)

# Blend the last second into the first in linear light. No reverse playback.
def read(i):
    frame = Image.open(src / 'current' / ('%03d.png' % i))
    assert frame.size == size, frame.size
    return np.asarray(grade(frame),dtype=np.float32)


args = [imageio_ffmpeg.get_ffmpeg_exe(),'-loglevel','error','-y','-f','rawvideo','-pix_fmt','rgb24','-s','980x400','-r','24','-i','-',
        '-an','-c:v','libvpx-vp9','-pix_fmt','yuv420p','-threads','4','-row-mt','1','-crf','24','-b:v','0','-speed','3',str(art/'river-current.webm')]
with subprocess.Popen(args, stdin=subprocess.PIPE) as encoder:
    for i in range(24,120):
        pic=read(i)
        if i >= 96:
            t = (i - 96) / 24
            w = t*t*(3-2*t)
            pic = np.sqrt(pic**2*(1-w)+read(i-96)**2*w)
        pic[np.asarray(mask)==0] = [115,142,157]
        encoder.stdin.write(pic.astype('uint8').tobytes())
    encoder.stdin.close()
    if encoder.wait():
        raise SystemExit('VP9 encoding failed')
