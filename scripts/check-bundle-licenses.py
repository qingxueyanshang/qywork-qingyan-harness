"""按桌面资源清单核对解包后的许可文件。"""

import json
import sys
from pathlib import Path


tauri = Path(__file__).resolve().parents[1] / 'apps/desktop/src-tauri'
resources = json.loads((tauri / 'tauri.conf.json').read_text('utf-8'))['bundle']['resources']
files = {dest: tauri / src for src, dest in resources.items() if dest.startswith('licenses/')}
for directory in sys.argv[1:]:
    roots = [p.parent for p in Path(directory).rglob('licenses') if (p / 'COMMERCIAL.md').is_file()]
    if len(roots) != 1:
        sys.exit(f'{directory}: expected one licenses directory, found {len(roots)}')
    for dest, source in files.items():
        if (roots[0] / dest).read_bytes() != source.read_bytes():
            sys.exit(f'{directory}: unexpected contents in {dest}')
    print(f'{directory}: verified {len(files)} license files')
