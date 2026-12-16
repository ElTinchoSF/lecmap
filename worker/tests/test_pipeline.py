# Tests de normalización de audio (_to_wav): libsndfile no lee AAC/m4a.
import shutil
import subprocess
import wave

import pytest

from worker.pipeline import _to_wav


def test_to_wav_wav_pasa_sin_conversion(tmp_path):
    p = tmp_path / "clase.wav"
    p.write_bytes(b"RIFF....")
    ruta, derived = _to_wav(str(p))
    assert ruta == str(p)
    assert derived is None


def test_to_wav_flac_pasa_sin_conversion(tmp_path):
    p = tmp_path / "clase.flac"
    p.write_bytes(b"fLaC")
    ruta, derived = _to_wav(str(p))
    assert ruta == str(p)
    assert derived is None


def _escribir_sine_wav(path, segundos=1, sr=16000):
    import math
    import struct

    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        frames = b"".join(
            struct.pack("<h", int(12000 * math.sin(2 * math.pi * 440 * i / sr)))
            for i in range(sr * segundos)
        )
        w.writeframes(frames)


@pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg no está en el host")
def test_to_wav_convierte_m4a_y_resultado_es_legible(tmp_path):
    import soundfile as sf

    wav_orig = tmp_path / "orig.wav"
    _escribir_sine_wav(wav_orig)
    m4a = tmp_path / "clase.m4a"
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", str(wav_orig), str(m4a)],
        check=True,
    )
    # El m4a NO es legible para soundfile (la causa del bug original):
    with pytest.raises(Exception):
        sf.read(str(m4a))

    ruta, derived = _to_wav(str(m4a))
    assert derived == ruta and ruta.endswith(".wav")
    data, sr = sf.read(ruta)
    assert sr == 16000 and len(data) > 0
    # el wav derivado se limpia con el finally de transcribe_audio; acá lo
    # borramos nosotros para no dejar residuos en el tmp del test.
    import os
    os.unlink(derived)


# --- diarización por chunks (_diarize_long) --------------------------------

class _FakeSegment:
    def __init__(self, start, end, speaker):
        self.start = start
        self.end = end
        self.speaker = speaker


class _FakeResult:
    def __init__(self, segments):
        self.segments = segments


@pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="ffmpeg/ffprobe no están en el host",
)
def test_diarize_long_particiona_y_cubre_la_linea(tmp_path):
    from worker.pipeline import _audio_duration, _diarize_long

    wav = tmp_path / "clase.wav"
    _escribir_sine_wav(wav, segundos=12)

    llamadas = []

    def fake_diarize(path):
        llamadas.append(path)
        d = _audio_duration(path)
        return _FakeResult([
            _FakeSegment(0.0, d / 2, "SPEAKER_00"),
            _FakeSegment(d / 2, d, "SPEAKER_01"),
        ])

    turns = _diarize_long(str(wav), fake_diarize, chunk_s=5.0, overlap_s=2.0)

    # particionó de verdad (12s >5s de chunk)
    assert len(llamadas) > 1
    assert all(".part" in p for p in llamadas)
    # los temporales `.partN.wav` se limpiaron
    assert not list(tmp_path.glob("*.part*.wav"))
    # cobertura completa sin huecos ni solapes entre turnos consecutivos
    assert turns[0]["start"] == pytest.approx(0.0)
    assert turns[-1]["end"] == pytest.approx(12.0, abs=0.05)
    for a, b in zip(turns, turns[1:]):
        assert a["end"] <= b["start"] + 1e-6
    # labels finales renumerados (sin nombres temporales de chunk)
    assert all("#" not in t["speaker"] for t in turns)
    assert all(t["speaker"].startswith("SPEAKER_") for t in turns)


@pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="ffmpeg/ffprobe no están en el host",
)
def test_diarize_long_corto_llama_al_diarize_una_sola_vez(tmp_path):
    from worker.pipeline import _diarize_long

    wav = tmp_path / "corto.wav"
    _escribir_sine_wav(wav, segundos=3)

    llamadas = []

    def fake_diarize(path):
        llamadas.append(path)
        return _FakeResult([_FakeSegment(0.0, 3.0, "SPEAKER_00")])

    turns = _diarize_long(str(wav), fake_diarize, chunk_s=600.0, overlap_s=60.0)

    assert len(llamadas) == 1
    assert llamadas[0] == str(wav)
    assert turns == [{"start": 0.0, "end": 3.0, "speaker": "SPEAKER_00"}]
