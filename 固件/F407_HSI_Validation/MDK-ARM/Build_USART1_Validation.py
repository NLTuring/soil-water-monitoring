"""Rebuild the current Keil project's sources with the installed ARMCC 5 tools.

This does not connect to ST-LINK or program a target. Normal Keil F7 remains
the preferred interactive build. Uses the project's generated scatter file.
"""
import argparse
from pathlib import Path
import datetime
import subprocess
import xml.etree.ElementTree as ET

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--variant', choices=('default', 'r8-hello', 'r7-local'), default='default',
                    help='default uses app_config.h; the other images use separate output directories')
parser.add_argument('--toolchain', type=Path, default=Path(r'C:\Keil_v5\ARM\ARMCC\bin'),
                    help='directory containing armcc.exe, armasm.exe, armlink.exe and fromelf.exe')
args = parser.parse_args()
work = Path(__file__).resolve().parent
project = work / "F407_HSI_Validation.uvprojx"
toolchain = args.toolchain.resolve()
for tool in ('armcc', 'armasm', 'armlink', 'fromelf'):
    if not (toolchain / (tool + '.exe')).is_file():
        raise SystemExit(f'Missing {tool}.exe in {toolchain}; specify --toolchain or build in uVision.')
tree = ET.parse(project)
target = tree.find(".//Target")
project_output = work / target.findtext("./TargetOption/TargetCommonOption/OutputDirectory")
output = project_output if args.variant == 'default' else work / ('build-' + args.variant)
output.mkdir(exist_ok=True)
log_path = (work / "USART1_validation_build.log" if args.variant == 'default'
            else output / 'build.log')
objects = []

with log_path.open("w", encoding="utf-8") as log:
    def record(text):
        print(text, flush=True)
        log.write(text + "\n")
        log.flush()

    def run(arguments):
        result = subprocess.run([str(x) for x in arguments], cwd=work,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        text = result.stdout.decode("utf-8", errors="replace").strip()
        if text:
            record(text)
        if result.returncode:
            raise SystemExit(result.returncode)

    record("Build time: " + datetime.datetime.now().isoformat(timespec="seconds"))
    record("Full rebuild via installed Keil ARMCC 5 tools; no target programming.")
    includes = target.findtext(".//Cads/VariousControls/IncludePath").split(";")
    defines = target.findtext(".//Cads/VariousControls/Define").split(",")
    if args.variant == 'r8-hello':
        defines += ['APP_AIR_MODE=8', 'CLOUD_PAYLOAD_MODE=1']
    elif args.variant == 'r7-local':
        defines += ['APP_AIR_MODE=7']
    record('Variant: ' + args.variant + '; defines: ' + ','.join(defines))
    for node in target.findall("./Groups/Group/Files/File"):
        source = work / node.findtext("FilePath")
        if source.suffix.lower() not in (".c", ".s"):
            continue
        obj = output / (source.stem + ".o")
        objects.append(obj)
        record("Compiling " + source.name)
        if source.suffix.lower() == ".c":
            command = [toolchain / "armcc.exe", "--cpu=Cortex-M4.fp.sp", "-c",
                       "--c99", "--apcs=interwork", "-O3", "-g", "--split_sections"]
            command += ["-D" + value for value in defines if value]
            command += ["-I" + value for value in includes if value]
        else:
            command = [toolchain / "armasm.exe", "--cpu=Cortex-M4.fp.sp",
                       "--apcs=interwork", "-g"]
        run(command + ["-o", obj, source])

    axf = output / "F407_HSI_Validation.axf"
    # All variants use the memory layout generated for this target by uVision.
    scatter = project_output / "F407_HSI_Validation.sct"
    if not scatter.exists():
        raise SystemExit("Missing scatter file: " + str(scatter))
    record("Linking " + axf.name)
    run([toolchain / "armlink.exe", "--cpu=Cortex-M4.fp.sp", "--strict",
         "--scatter", scatter, "--summary_stderr", "--info=summarysizes",
         "--map", "--xref", "--callgraph", "--symbols",
         "--list", output / "USART1_validation.map", "-o", axf] + objects)
    run([toolchain / "fromelf.exe", "--i32combined", "--output",
         output / "F407_HSI_Validation.hex", axf])
    record("Full rebuild succeeded: all source files assembled/compiled, linked, HEX generated.")
