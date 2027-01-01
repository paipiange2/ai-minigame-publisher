"""Prepare pinned test dependencies only. No source from a game is uploaded."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import hashlib
import subprocess
import tarfile
import zipfile

root = Path(__file__).resolve().parents[2] / "runs"
vendor = root / "eg-vendor"
vendor.mkdir(exist_ok=True, parents=True)
revision = "cfb39d2f988feb5918eb83697145b5a35adabf58"
cdn = "https://cdn.jsdelivr.net/npm/"
deps = [
    ("eg-crisp-lock.zip", "https://codeload.github.com/abagames/crisp-game-lib-games/zip/" + revision, "6fb40ebbc659dcda5be5ea278e09237081d6bf765fc051d8a7344b5cfd6e45f6"),
    ("eg-lib-0.js", cdn+"crisp-game-lib@1.0.2/docs/bundle.js", "369a482a5341968f66c8f3df31a8fbdf4e39b92aa49b536faaa11d12d10ce6d2"),
    ("eg-lib-1.js", cdn+"sounds-some-sounds@2.0.0/build/index.js", "ce6f6304e1cdc9c0bc2f46eee2bdd428355728850c194fc0b9172d7ebb56014f"),
    ("eg-lib-2.js", cdn+"lodash.clonedeep@4.5.0/index.js", "43e8e3a411bc763300082c0cefe036ef344cd5fb840b6649d878338a3ec2bc02"),
    ("eg-corpus-3", "https://registry.npmjs.org/three/-/three-0.160.0.tgz", "1ee2f935c4f555814b388e87b5ef78a44856bd2e9d0feb88643a6e193fb42856"),
    ("eg-corpus-4", "https://registry.npmjs.org/phaser/-/phaser-3.90.0.tgz", "c4e3a8da498ab94aa8859c7a32cb89140d94bfd95d769bee36a98cdef1bea6e6"),
]

def fetch(dep):
    name, url, digest = dep
    file = root / name
    if not file.exists():
        tmp = file.with_suffix(".download")
        subprocess.run(["curl","-fsSL","--retry","2","--max-time","150",url,"-o",str(tmp)], check=True)
        if hashlib.sha256(tmp.read_bytes()).hexdigest() != digest:
            raise ValueError(name)
        tmp.replace(file)
    if hashlib.sha256(file.read_bytes()).hexdigest() != digest:
        raise ValueError("Dependency drift: " + name)

with ThreadPoolExecutor(4) as pool:
    list(pool.map(fetch, deps))
with zipfile.ZipFile(root / "eg-crisp-lock.zip") as z:
    prefix = f"crisp-game-lib-games-{revision}/"
    (vendor / "aba.LICENSE").write_bytes(z.read(prefix+"LICENSE.txt"))
    for name in z.namelist():
        if name.startswith(prefix+"docs/") and name.endswith("/main.js"):
            slug = name.split("/")[-2]
            if slug.isalnum():
                (vendor / f"aba-{slug}.js").write_bytes(z.read(name))
for i,name,src,license_name in [(3,"three","build/three.min.js","LICENSE"),(4,"phaser","dist/phaser-arcade-physics.min.js","LICENSE.md")]:
    with tarfile.open(root / f"eg-corpus-{i}") as z:
        for fn,ext in [(src,".min.js"),(license_name,".LICENSE")]:
            (vendor / (name+ext)).write_bytes(z.extractfile("package/"+fn).read())
