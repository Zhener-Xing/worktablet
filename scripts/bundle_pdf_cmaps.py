"""Embed the Adobe character maps supplied with the editor's pdfjs-dist release.

Run npm pack pdfjs-dist@6.5.438 --ignore-scripts in build/, then pass the tarball
to this script. Never resolve document-supplied mapping names over the network.
"""
import base64
import json
from pathlib import Path
import sys
import tarfile

vendor = Path(__file__).resolve().parents[1] / "notebook/assets/vendor"
version = (vendor / 'pdf-loader.js').read_text().split('PDF.js ',1)[1].split()[0]
with tarfile.open(sys.argv[1], 'r:gz') as package:
    meta = json.load(package.extractfile("package/package.json"))
    if meta["name"] != "pdfjs-dist" or meta["version"] != version:
        raise ValueError("The CMap and PDF.js versions must match")
    license_text = package.extractfile('package/cmaps/LICENSE').read().decode().strip()
    mappings = {}
    for name in sorted(package.getnames()):
        if name.startswith("package/cmaps/") and name.endswith(".bcmap"):
            mappings[Path(name).name] = base64.b64encode(package.extractfile(name).read()).decode()
    if not {"Adobe-GB1-UCS2.bcmap", "Adobe-CNS1-UCS2.bcmap"} <= mappings.keys():
        raise ValueError("Missing Chinese data")

with (vendor / "pdf-cmaps.js").open("w") as out:
    out.write("/* Generated from pdfjs-dist " + version + " by scripts/bundle_pdf_cmaps.py\n")
    out.write("\n".join(line.rstrip() for line in license_text.splitlines()))
    out.write("\n*/\nconst worktabletPdfMaps = Object.freeze(")
    json.dump(mappings, out, indent=2)
    out.write(");\n")
print(f"Embedded {len(mappings)} PDF character maps")
