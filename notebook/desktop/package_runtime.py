"""Bundle the tested macOS Node and Python runtimes without personal configuration."""
from pathlib import Path
import os,platform,shutil,subprocess,sys,tempfile

project=Path(__file__).resolve().parents[2]
contents=Path(sys.argv[1]).resolve()/'Contents'
base=Path(sys.base_prefix)
version='python%d.%d'%sys.version_info[:2]
arch=platform.machine()
packages=Path(os.environ.get('WORKTABLET_VENV',project/'.venv'))/'lib'/version/'site-packages'
resources=contents/'Resources'
node=Path(shutil.which('node')).resolve()
def run(*args):
    subprocess.run(args,check=True,stdout=subprocess.DEVNULL)
def sign(p):
    run('codesign','-f','-s','-','--timestamp=none',p)
def local_binary(src,dest):
    arches=subprocess.check_output(['lipo','-archs',src],text=True).split()
    if arch not in arches: raise ValueError(f'Unsupported runtime architecture: {src}')
    if len(arches)>1: run('lipo',src,'-thin',arch,'-output',dest)
    else: shutil.copy2(src,dest)
def patch(p):
    lines=subprocess.check_output(['otool','-arch',arch,'-L',p],text=True).splitlines()
    changes=[]
    for line in lines[1:]:
        old=line.strip().split(' (compatibility')[0]
        if not old.startswith(str(base)+'/'): continue
        linked=python/Path(old).relative_to(base)
        if not linked.exists(): raise FileNotFoundError(linked)
        if linked==p: changes.extend(['-id','@loader_path/'+p.name])
        else: changes.extend(['-change',old,'@loader_path/'+os.path.relpath(linked,p.parent)])
    if changes:
        run('install_name_tool',*changes,p)
        sign(p)

if not (base/'Python').is_file(): raise SystemExit("Use the python.org macOS framework and its matching venv")
if int(subprocess.check_output([node,'-p','process.versions.node.split(".")[0]'])) < 24: raise SystemExit('Node 24+ required')
local_binary(node,contents/'MacOS/node')
sign(contents/'MacOS/node')
with tempfile.TemporaryDirectory(dir=contents.parent.parent) as temp:
    receiver=Path(temp)/'receiver'
    (receiver/'scripts').mkdir(parents=True)
    for file in ['ble_bridge.py','bind_wifi_socket.py','scan_ppt.py','scan_review.py','scan_review.html','wifi_setup.html']:
        shutil.copy2(project/'scripts'/file,receiver/'scripts'/file)
    (receiver/'src/worktablet').mkdir(parents=True)
    for source in (project/'src/worktablet').glob('*.ts'):
        shutil.copy2(source,receiver/'src/worktablet'/source.name)
    (receiver/'package.json').write_text('{"type":"module","private":true}\n')
    helper='worktablet WiFi Import.app'
    shutil.copytree(project/'dist'/helper,receiver/'dist'/helper)
    python=receiver/'python'
    (python/'bin').mkdir(parents=True)
    (python/'lib').mkdir()
    local_binary(base/'Resources/Python.app/Contents/MacOS/Python',python/'bin/python')
    local_binary(base/'Python',python/'Python')
    for lib in ['libcrypto.3.dylib','libssl.3.dylib','libncurses.6.dylib','libpanel.6.dylib']:
        local_binary(base/'lib'/lib,python/'lib'/lib)
    lib=python/'lib'/version
    shutil.copytree(base/'lib'/version,lib,ignore=shutil.ignore_patterns(
        'site-packages','__pycache__','*.pyc','test','tests','ensurepip','idlelib',
        'tkinter','_tkinter*','turtledemo','config-*','*.a','.DS_Store'))
    for binary in [python/'bin/python',python/'Python',*(python/'lib').glob('*.dylib'),*(lib/'lib-dynload').glob('*.so')]:
        patch(binary)
    # Keep the venv isolated from global site-packages, caches and developer tools.
    site=lib/'site-packages'
    for name in ['bleak','AppKit','Cocoa','CoreBluetooth','CoreFoundation','Foundation','PyObjCTools','dispatch','libdispatch','objc','numpy','cv2']:
        shutil.copytree(packages/name,site/name,ignore=shutil.ignore_patterns('__pycache__','*.pyc','tests','.DS_Store'))
    for d in packages.glob('*.dist-info'):
        if d.name.startswith(('pyobjc_','bleak-','numpy-','opencv_python_headless-')):
            shutil.copytree(d,site/d.name,ignore=shutil.ignore_patterns('direct_url.json','RECORD'))
    subprocess.run([python/'bin/python','-I','-B','-c',
        "import sys, pathlib, ssl, cv2, numpy, bleak, CoreBluetooth; assert pathlib.Path(sys.prefix)==pathlib.Path(sys.argv[1]); assert all(pathlib.Path(m.__file__).is_relative_to(sys.prefix) for m in [cv2,numpy,bleak,CoreBluetooth])",python],check=True)
    dest=resources/'receiver'
    if dest.exists(): shutil.rmtree(dest)
    receiver.rename(dest)
