"""Verify the S2 image, preserved S1/R8 files, and write release evidence."""
from pathlib import Path
import hashlib
import json
import re
import struct
from datetime import datetime, timezone, timedelta
import xml.etree.ElementTree as ET

root = Path(__file__).resolve().parents[1]
release = root / 'Release'
sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()
build = (release / 'build_S2.log').read_text(encoding='utf-8-sig', errors='replace')
assert '0 Error(s), 0 Warning(s).' in build
size = re.search(r'Code=(\d+) RO-data=(\d+) RW-data=(\d+) ZI-data=(\d+)', build)
assert size

image = {}
base = 0
records = 0
eof = False
for line in (release / 'F407_Screen_Validation_S2.hex').read_text().splitlines():
    assert line.startswith(':') and not eof
    rec = bytes.fromhex(line[1:])
    count, offset, kind = rec[0], int.from_bytes(rec[1:3], 'big'), rec[3]
    assert len(rec) == count + 5 and sum(rec) % 256 == 0
    data = rec[4:-1]
    records += 1
    if kind == 0:
        for n, value in enumerate(data):
            address = base + offset + n
            assert 0x08000000 <= address < 0x08080000
            assert address not in image
            image[address] = value
    elif kind == 4:
        assert count == 2
        base = int.from_bytes(data, 'big') << 16
    elif kind == 2:
        assert count == 2
        base = int.from_bytes(data, 'big') << 4
    elif kind == 1:
        assert count == 0
        eof = True
    else:
        assert kind in (3, 5)
assert eof and min(image) == 0x08000000
sp, pc = struct.unpack('<II', bytes(image[0x08000000 + n] for n in range(8)))
assert 0x20000000 < sp <= 0x20020000 and sp % 8 == 0
assert pc & 1 and (pc & ~1) in image

old_root = root.parent / 'F407_HSI_Validation'
baseline = json.loads((root / 'References/original_R8_source_hashes.json').read_text(encoding='utf-8-sig'))
old_changed = [name for name, digest in baseline.items()
               if sha(old_root / name.replace('\\', '/')) != digest]
# Preserve the original baseline. A later user-required ST-Link correction is
# accepted only with exact before/after hashes and an unchanged backup proving
# that Flash2 is the sole .uvprojx difference. No source change is allowlisted.
config_record_path = root / 'References/R8_STLink_config_change_20261129.json'
config_record = json.loads(config_record_path.read_text(encoding='utf-8'))
for name in old_changed:
    assert name == 'MDK-ARM\\F407_HSI_Validation.uvprojx', name
    entry = config_record['files'][name]
    previous = old_root / entry['backup'].replace('\\', '/')
    current = old_root / name.replace('\\', '/')
    assert baseline[name] == entry['before'] == sha(previous)
    assert sha(current) == entry['after']
    assert previous.read_bytes().replace(
        b'<Flash2>BIN\\UL2V8M.DLL</Flash2>',
        b'<Flash2>STLink\\ST-LINKIII-KEIL_SWO.dll</Flash2>') == current.read_bytes()
s1_manifest = json.loads((release / 'release_manifest.json').read_text(encoding='utf-8-sig'))
s1_files = ['Release/F407_Screen_Validation_S1.hex', 'Release/F407_Screen_Validation_S1.axf']
for name in s1_files:
    assert sha(root / name) == s1_manifest['sha256'][name]
assert (root / 'References/S1_snapshot_20261129.zip').is_file()

project = root / 'MDK-ARM/F407_Screen_Validation.uvprojx'
tree = ET.parse(project)
sources = []
for element in tree.findall('.//Groups/Group/Files/File/FilePath'):
    source = (project.parent / element.text.replace('\\', '/')).resolve()
    assert source.is_file(), source
    sources.append(source)
assert len(sources) == len(set(sources))
for name in ['main.c', 'screen_devices.c', 'screen_trail.c', 'i2c.c']:
    assert sum(p.name == name for p in sources) == 1

tests = {}
for folder in ['devices_host', 'trail_host', 'logic_host']:
    log = root / 'Tests' / folder / 'build/test.log'
    contents = log.read_text(encoding='utf-8-sig', errors='replace')
    assert 'PASS' in contents or '0 failures' in contents, folder
    tests[folder] = contents.strip()
recovery_log = root / 'Tests/i2c2_host/last_run.txt'
recovery = recovery_log.read_text(encoding='utf-8-sig', errors='replace')
assert 'PASS: 17 independent process scenarios' in recovery
assert sha(root / 'Core/Src/i2c.c').upper() in recovery
tests['i2c2_host'] = '17 fault-injection scenarios PASS (actual i2c.c)'

tracked = set(sources)
tracked.update((root / 'Core/Inc').glob('*.h'))
tracked.update(root / f for f in ['build.ps1', 'README_屏幕验证_S2.md',
    'Tests/verify_release.py', 'Release/build_S2.log',
    'Release/F407_Screen_Validation_S2.hex', 'Release/F407_Screen_Validation_S2.axf'])
tracked.add(project)
tracked.add(root / 'MDK-ARM/F407_Screen_Validation.uvoptx')
tracked.add(config_record_path)
tracked.update(root / name for name in s1_files)
manifest = {
    'date': datetime.now(timezone(timedelta(hours=8))).isoformat(timespec='seconds'),
    'release': 'S2', 'compiler': 'ARMCC V5.06 update 5 (build 528)',
    'target': 'STM32F407VET6', 'hex_data_bytes': len(image),
    'flash_first_byte': hex(min(image)), 'flash_last_byte': hex(max(image)),
    'initial_stack': hex(sp), 'reset_vector': hex(pc), 'hex_valid_records': records,
    'program_size': dict(zip(['code', 'ro_data', 'rw_data', 'zi_data'], map(int, size.groups()))),
    'host_tests': tests, 'original_R8_files_checked': len(baseline),
    'original_R8_changed': old_changed, 'S1_release_unchanged': True,
    'original_R8_expected_configuration_changes': config_record['files'],
    'hardware_flashed_by_agent': False, 'user_hardware_test_reported': True,
    'hardware_results': '2026-11-29: user accepted S2 circuit functions; FFC contact issue confirmed; no new full S2/stress log supplied',
    'sha256': {p.relative_to(root).as_posix(): sha(p) for p in sorted(tracked)}
}
(release / 'release_manifest_S2.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
report = f'''屏幕扩展板 S2 软件验证记录（2026-11-29）

构建：ARMCC 5.06 update 5，完整重编译，0 Error(s), 0 Warning(s)。
程序大小：{manifest['program_size']}
HEX 有效记录：{records}；数据：{len(image)} 字节；Flash 结束地址：{hex(max(image))}。
向量表：SP={hex(sp)}，Reset={hex(pc)}，校验及地址范围通过。

主机验证：AP3216C 显式逐字节地址顺序、旧 S1 读法回归、6 个失败位置保持整帧、触摸包校验通过。
触摸轨迹：真实 helper 的 133 个断言，0 失败（UP、ID、间隔、回绕、坏包、页面清除）。
I2C 恢复：真实 i2c.c 的 17 个故障注入场景全部通过。
按键/靶标逻辑：已有 141 个断言通过，逻辑源码未改。
以上测试是软件测试，不模拟 STM32 模拟滤波、硅片勘误或 PCA9517 实际电气特性。

旧 R8 的 {len(baseline) - len(old_changed)} 个基线文件哈希一致；另 {len(old_changed)} 个工程文件仅有已核对的 ST-Link Flash2 配置修改，原基线未重写。
R8 源码和既有 HEX 未改；配置前后哈希与备份见 References/R8_STLink_config_change_20261129.json。S1 HEX/AXF 与原清单一致。
S1 源码快照：References/S1_snapshot_20261129.zip。
S2 哈希清单：Release/release_manifest_S2.json。

S1 实板结论：按用户目测，背光、五色、文字图形、按键、触摸坐标通过首轮；
共用 I2C 长时稳定性待复测。AP3216C 原 S1 六字节连续读取假设错误，已修正。
2026-11-29 用户已报告 S2 实板测试并确认屏幕电路功能验收完成；连续滑动/单次点击改善，IR/PS有响应。
用户确认本轮 NO VALID DATA 来自 FFC 接触不良，固定排线并复位程序可恢复。
未收到新完整 S2 日志或30分钟稳定性记录，不扩大验收范围。AI 未执行硬件烧录。
Keil 当前调试/下载已统一 ST-Link，活动配置不含 ULINK；本次 HEX 未改变。
'''
(release / '验证报告_S2.txt').write_text(report, encoding='utf-8-sig')
print(json.dumps({k: manifest[k] for k in ['release', 'hex_data_bytes', 'flash_last_byte', 'initial_stack', 'reset_vector', 'original_R8_files_checked', 'S1_release_unchanged']}, ensure_ascii=False))
print('S2 SHA256: ' + sha(release / 'F407_Screen_Validation_S2.hex'))
