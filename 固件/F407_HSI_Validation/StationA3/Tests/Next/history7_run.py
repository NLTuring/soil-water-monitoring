from pathlib import Path
import os,subprocess,tempfile
here=Path(__file__).resolve().parent
src=here/'history7_test.c'; impl=here.parents[1]/'R2/Next/history7.c'; include=impl.parent
vcroot=Path(os.environ['ProgramFiles'])/'Microsoft Visual Studio/2022/Community/VC/Tools/MSVC'
vc=max(vcroot.glob('14.*')); sdk=Path(os.environ['ProgramFiles(x86)'])/'Windows Kits/10'
version=max((sdk/'Include').glob('10.*')).name; inc=sdk/'Include'/version
env=dict(os.environ); env.update(PATH=str(vc/'bin/Hostx64/x64')+os.pathsep+env['PATH'],INCLUDE=os.pathsep.join(map(str,(vc/'include',inc/'ucrt',inc/'shared',inc/'um'))),LIB=os.pathsep.join(map(str,(vc/'lib/x64',sdk/'Lib'/version/'ucrt/x64',sdk/'Lib'/version/'um/x64'))))
with tempfile.TemporaryDirectory(prefix='history7-') as d:
 exe=Path(d)/'history7.exe'
 subprocess.run([vc/'bin/Hostx64/x64/cl.exe','/nologo','/W4','/WX','/TC','/I'+str(include),str(src),str(impl),'/Fe:'+str(exe)],check=True,cwd=d,env=env)
 subprocess.run([str(exe)],check=True,cwd=d,env=env)
