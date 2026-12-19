"""Cache CC0 maps for the river model from Poly Haven. No third-party requests in the dashboard."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import md5
from pathlib import Path
from time import sleep
import requests

CACHE = Path(__file__).resolve().parents[2] / '.field-work' / 'sources'
MODELS = ['rock_moss_set_02', 'tree_small_02', 'shrub_02', 'shrub_04', 'flower_ursinia', 'flower_stinkkruid']
MAPS = ['grass_ground', 'brown_mud_rocks_01', 'ganges_river_pebbles', 'farm_soil', 'mossy_rock']
SKY = 'kloofendal_48d_partly_cloudy_puresky'

def download(args):
    path, info = args
    assert CACHE in path.resolve().parents and info['url'].startswith('https://dl.polyhaven.org/file/ph-assets/')
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file() and md5(path.read_bytes()).hexdigest() == info['md5']:
        return
    for i in range(4):
        try:
            resp = requests.get(info['url'], timeout=65)
            resp.raise_for_status()
            if md5(resp.content).hexdigest() != info['md5']:
                raise ValueError('File checksum mismatch')
            path.write_bytes(resp.content)
            print(path.name, len(resp.content), flush=True)
            return
        except (ValueError, requests.RequestException):
            if i == 3:
                raise
            sleep(i + 1)

def files(key):
    req = requests.get('https://api.polyhaven.com/files/' + key, timeout=40)
    req.raise_for_status()
    meta = req.json()
    if key == SKY:
        return [(CACHE / 'sky.hdr', meta['hdri']['4k']['hdr'])]
    if key in MODELS:
        blend = meta['blend']['1k']['blend']
        textures = [(CACHE / name, value) for name, value in blend.get('include', {}).items()]
        return [(CACHE / (key + '.blend'), blend), *textures]
    return [(CACHE / (key + '_' + kind + '.jpg'), meta[kind]['2k']['jpg'])
            for kind in ['Diffuse', 'Displacement']]

if __name__ == '__main__':
    with ThreadPoolExecutor(5) as pool:
        targets = [pair for group in pool.map(files, [SKY, *MAPS, *MODELS]) for pair in group]
        list(pool.map(download, targets))

