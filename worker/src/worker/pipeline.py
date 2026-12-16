"""Pipeline de transcripción: faster-whisper (texto) + diarize (hablantes).

Los modelos se cargan perezosamente al primer uso y se cachean: la VM free
tiene poca RAM, así que no cargamos nada hasta que llegue un pedido.
"""

import os
import subprocess

from .chunked import (
    DEFAULT_CHUNK_S,
    DEFAULT_OVERLAP_S,
    match_speakers,
    plan_chunks,
    renumber,
    stitch_turns,
)
from .merge import merge_speakers

WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "small")
# En la VM el CPU es limitado: int8 reduce mucho la memoria y va más rápido
# con calidad suficiente para clases en español.
WHISPER_COMPUTE = os.environ.get("WHISPER_COMPUTE_TYPE", "int8")
WHISPER_LANGUAGE = os.environ.get("WHISPER_LANGUAGE", "es")
# Diarización por chunks (ver chunked.py). DIARIZE_CHUNK_S=0 la desactiva.
CHUNK_S = float(os.environ.get("DIARIZE_CHUNK_S", str(int(DEFAULT_CHUNK_S))))
OVERLAP_S = float(os.environ.get("DIARIZE_OVERLAP_S", str(int(DEFAULT_OVERLAP_S))))

_faster_whisper = None
_diarize = None


def _to_wav(audio_path):
    """Normaliza a WAV 16 kHz mono para diarize/VAD.

    libsndfile (que usan diarize y silero VAD) no lee AAC/m4a y falla con
    "Format not recognised" aunque el archivo sea válido. WAV y FLAC pasan
    sin conversión; el resto se convierte con ffmpeg (instalado en la imagen).

    Devuelve (ruta_a_usar, derived_o_None): derived es la ruta a borrar
    cuando nosotros la creamos.
    """
    if audio_path.lower().endswith((".wav", ".flac")):
        return audio_path, None
    wav_path = audio_path + ".wav"
    proc = subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", audio_path,
         "-ar", "16000", "-ac", "1", wav_path],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"ffmpeg no pudo convertir el audio: {proc.stderr.strip()[:200]}"
        )
    return wav_path, wav_path


def _load_faster_whisper():
    global _faster_whisper
    if _faster_whisper is None:
        from faster_whisper import WhisperModel

        _faster_whisper = WhisperModel(
            WHISPER_MODEL, device="cpu", compute_type=WHISPER_COMPUTE,
        )
    return _faster_whisper


def _load_diarize():
    global _diarize
    if _diarize is None:
        from diarize import diarize as diarize_fn

        _diarize = diarize_fn
    return _diarize


def _audio_duration(audio_path):
    """Duración en segundos vía ffprobe (wav/flac/m4a…)."""
    proc = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", audio_path],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"ffprobe no pudo medir el audio: {proc.stderr.strip()[:200]}"
        )
    return float(proc.stdout.strip())


def _split_audio(audio_path, chunks):
    """Corta el WAV en partes con ffmpeg; devuelve las rutas creadas."""
    parts = []
    for i, (start, end) in enumerate(chunks):
        part = f"{audio_path}.part{i}.wav"
        proc = subprocess.run(
            ["ffmpeg", "-y", "-v", "error",
             "-ss", f"{start:.3f}", "-t", f"{end - start:.3f}",
             "-i", audio_path, "-ar", "16000", "-ac", "1", part],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"ffmpeg no pudo cortar el audio: {proc.stderr.strip()[:200]}"
            )
        parts.append(part)
    return parts


def _diarize_long(audio_path, diarize_fn, chunk_s=None, overlap_s=None):
    """Diariza `audio_path` devolviendo turnos (dicts) en tiempo global.

    Si el archivo supera `chunk_s`, lo corta con solape, diariza cada parte
    por separado (evita el pico de memoria del clustering espectral en
    archivos largos) y alinea los labels entre vecinos por acuerdo de frames
    en la superposición. Si entra entero en un chunk, es un solo call.
    """
    chunk_s = CHUNK_S if chunk_s is None else chunk_s
    overlap_s = OVERLAP_S if overlap_s is None else overlap_s
    duration = _audio_duration(audio_path)

    if chunk_s <= 0 or duration <= chunk_s:
        result = diarize_fn(audio_path)
        return [
            {"start": s.start, "end": s.end, "speaker": s.speaker}
            for s in result.segments
        ]

    chunks = plan_chunks(duration, chunk_s, overlap_s)
    parts = _split_audio(audio_path, chunks)
    try:
        turns = []
        for i, (start, end) in enumerate(chunks):
            result = diarize_fn(parts[i])
            new = [
                {"start": s.start + start, "end": s.end + start, "speaker": s.speaker}
                for s in result.segments
            ]
            if i == 0:
                turns = new
                continue
            prev_end = chunks[i - 1][1]
            mapping = match_speakers(turns, new, start, prev_end)
            # Labels sin par en el solape: nombre único temporal para no
            # colisionar con los del acumulado; renumber los ordena al final.
            renamed = [
                {
                    **s,
                    "speaker": mapping[s["speaker"]]
                    if s["speaker"] in mapping
                    else f"{s['speaker']}#c{i}",
                }
                for s in new
            ]
            cut = (start + prev_end) / 2.0
            turns = stitch_turns(turns, renamed, cut)
        return renumber(turns)
    finally:
        for part in parts:
            try:
                os.unlink(part)
            except OSError:
                pass


def transcribe_audio(audio_path):
    """audio_path → lista de segmentos {start, end, speaker, text}.

    Primero diariza (necesita el audio completo), luego transcribe con
    timestamps y mergea por solape temporal.
    """
    audio_path, derived_wav = _to_wav(audio_path)
    try:
        diarize_fn = _load_diarize()
        turns = _diarize_long(audio_path, diarize_fn)

        model = _load_faster_whisper()
        whisper_segments, info = model.transcribe(
            audio_path, language=WHISPER_LANGUAGE, vad_filter=True,
        )
        segments = [
            {"start": s.start, "end": s.end, "text": s.text}
            for s in whisper_segments
        ]

        return {
            "segments": merge_speakers(segments, turns),
            "language": getattr(info, "language", WHISPER_LANGUAGE),
            "duration": getattr(info, "duration", None),
            "num_speakers": len({t["speaker"] for t in turns}),
        }
    finally:
        if derived_wav and os.path.exists(derived_wav):
            try:
                os.unlink(derived_wav)
            except OSError:
                pass
