"""隔离进程只接收朗读参数和参考录音字节，标准输出仅写 WAV。"""
import io
import json
import os
import subprocess
import sys
from pathlib import Path

output = sys.stdout.buffer
sys.stdout = sys.stderr
os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1')


def convert(raw, *args):
    from imageio_ffmpeg import get_ffmpeg_exe
    # 只接受解码器支持的音频流，不允许播放列表或外部资源。
    cmd = [get_ffmpeg_exe(), '-v', 'error', '-nostdin', '-protocol_whitelist', 'pipe',
           '-i', 'pipe:0', '-vn', *args, '-ac', '1', '-ar', '24000', '-f', 'f32le', 'pipe:1']
    proc = subprocess.run(cmd, input=raw, capture_output=True)
    if proc.returncode or not proc.stdout:
        raise ValueError('音频处理失败：' + proc.stderr.decode('utf-8', errors='replace')[:240])
    return proc.stdout


def synthesize(request):
    import numpy as np
    import soundfile as sf
    import torch
    from qwen_tts import Qwen3TTSModel

    params = request['params']
    clone = params.get('mode') == 'clone'
    reference = None
    if clone:
        reference = np.frombuffer(convert(sys.stdin.buffer.read()), dtype='<f4').copy()
    device = request['device']
    dtype = torch.float32
    if device.startswith('cuda'):
        torch.cuda.set_device(device)
        dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    folder = Path(request['models']) / ('Base' if clone else 'VoiceDesign')
    model = Qwen3TTSModel.from_pretrained(str(folder), device_map=device, dtype=dtype,
                                          attn_implementation='sdpa', local_files_only=True)
    if 'seed' in params:
        torch.manual_seed(params['seed'])
    args = {k: params[k] for k in ('temperature', 'top_k', 'top_p', 'repetition_penalty',
                                    'max_new_tokens') if k in params}
    args.update(text=request['text'], language=params.get('language', 'Auto'))
    with torch.inference_mode():
        if clone:
            transcript = params.get('ref_text', '').strip()
            samples, rate = model.generate_voice_clone(ref_audio=(reference, 24000),
                ref_text=transcript or None, x_vector_only_mode=not transcript, **args)
        else:
            samples, rate = model.generate_voice_design(instruct=params.get('instruct', ''), **args)
    data = np.asarray(samples[0], dtype='<f4')
    # 先改变音高，再补偿该操作带来的时长变化。单次 atempo 不超过两倍。
    filters = []
    speed = params.get('speed', 1)
    if params.get('pitch', 1) != 1:
        new_rate = round(rate * params['pitch'])
        filters.extend([f'asetrate={new_rate}', f'aresample={rate}'])
        speed *= rate / new_rate
    while speed > 2 or speed < 0.5:
        step = 2 if speed > 2 else 0.5
        filters.append(f'atempo={step}')
        speed /= step
    if speed != 1:
        filters.append(f'atempo={speed}')
    if params.get('volume', 1) != 1:
        filters.append(f"volume={params['volume']}")
    if filters:
        wav = io.BytesIO()
        sf.write(wav, data, rate, format='WAV', subtype='FLOAT')
        data = np.frombuffer(convert(wav.getvalue(), '-af', ','.join(filters)), dtype='<f4')
        rate = 24000
    if not data.size or not np.isfinite(data).all():
        raise ValueError('生成的音频无效')
    result = io.BytesIO()
    sf.write(result, data, rate, format='WAV', subtype='PCM_16')
    output.write(result.getvalue())


try:
    synthesize(json.loads(sys.stdin.buffer.readline()))
except Exception as exc:
    print(f'{type(exc).__name__}: {exc}', file=sys.stderr)
    sys.exit(1)
