"""覆盖 qy_render 的资源分配、帧写入、完成判定和跨进程断点复用。"""

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import qy_render as render


def frame(i):
    return bytes([i] * 16)


class RenderTest(unittest.TestCase):
    def test_cpus_memory_and_tasks_bound_workers(self):
        mib = 2**20
        self.assertEqual(render._parallelism(32, 3 * 1024 * mib, 550 * mib, 32), 4)
        self.assertEqual(render._parallelism(32, 512 * mib, 550 * mib, 32), 1)
        self.assertEqual(render._parallelism(8, 32 * 1024 * mib, 550 * mib, 32), 4)
        self.assertEqual(render._parallelism(32, 32 * 1024 * mib, 550 * mib, 2), 2)
        with patch.object(render.psutil, 'cpu_count', return_value=10):
            self.assertEqual(render._parallelism(16, 32 * 1024 * mib, 550 * mib, 32, .2, .01), 10)
            self.assertEqual(render._parallelism(16, 32 * 1024 * mib, 550 * mib, 32, .01, .2), 8)
            self.assertEqual(render._parallelism(16, 1024 * mib, 550 * mib, 32, .2, .01), 1)
        self.assertGreater(render._cpus(), 0)
        self.assertGreater(render._available(), 0)

    def test_encoder_memoryview_and_layout(self):
        cmd = render._encoder('ffmpeg', (1920, 1080), 30, 2)
        self.assertEqual(cmd[cmd.index('libx264') + 1:][:2], ['-threads', '2'])
        buf = bytearray(range(16))
        packed = render._pixels(buf, (2, 2))
        self.assertIs(packed.obj, buf)
        self.assertEqual(render._pixels(memoryview(buf)[::2], (2, 1)), bytes(buf[::2]))
        with self.assertRaises(ValueError):
            render._pixels(buf, (1, 1))

    def test_resume_rejects_incomplete_or_changed_input(self):
        with tempfile.TemporaryDirectory() as root:
            folder = Path(root)
            asset, output = folder / 'input', folder / 'sample.mp4'
            asset.write_bytes(b'a')
            output.write_bytes(b'previous')
            calls = []

            def encode(fn, size, cmd, start, stop, path):
                calls.append(start)
                path.write_bytes(b''.join(fn(i) for i in range(start, stop)))
                if len(calls) == 2:
                    raise RuntimeError('interrupted')
                return 100

            def concat(cmd, check):
                listing = Path(cmd[cmd.index('-i') + 1])
                result = b''.join((listing.parent / line.split()[1]).read_bytes()
                                  for line in listing.read_text().splitlines() if line.startswith('file '))
                Path(cmd[-1]).write_bytes(result)

            def run(key=0):
                render.render(frame, output, size=(2, 2), fps=2, frames=15, first=5,
                              workers=1, ffmpeg=sys.executable, inputs=[asset], cache=folder, key=key)

            with patch.object(render, '_encode', encode), patch.object(render.subprocess, 'run', concat):
                with self.assertRaisesRegex(RuntimeError, 'interrupted'):
                    run()
                self.assertEqual(output.read_bytes(), b'previous')
                self.assertEqual(len(list(folder.rglob('*.sha256'))), 1)
                self.assertFalse(list(folder.rglob('*.tmp.mp4')))
                run()
                self.assertEqual(calls, [5, 9, 9, 17])
                self.assertEqual(output.read_bytes(), b''.join(frame(i) for i in range(5, 20)))
                run()
                self.assertEqual(len(calls), 4)
                next(folder.rglob('9-17.mp4')).write_bytes(bytes(8 * 16))
                run()
                self.assertEqual(calls[4:], [9])
                asset.write_bytes(b'b')
                run()
                run(key=1)
                self.assertEqual(calls[5:], [5, 9, 17] * 2)
