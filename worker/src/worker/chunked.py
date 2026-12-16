"""Diarización por chunks para audios largos.

El clustering espectral de `diarize` es O(n²) en ventanas de embedding: una
clase de 93 min (~10k ventanas) pico ~3.6 GB y el kernel de la VM la mata
(oom-kill del 11-nov y del 16-dic). Cortar el WAV en chunks de ~10 min con
solape mantiene cada clustering chico. Los labels de cada chunk son
arbitrarios por corrida: se alinean entre vecinos por acuerdo de frames en
la zona de solape (uno a uno) y al final se renumeran por primera aparición.

Sólo funciones puras acá — el corte con ffmpeg y la llamada a diarize()
viven en pipeline.py.
"""

DEFAULT_CHUNK_S = 600.0
DEFAULT_OVERLAP_S = 60.0


def plan_chunks(duration, chunk_s=DEFAULT_CHUNK_S, overlap_s=DEFAULT_OVERLAP_S):
    """[(start, end)] que cubren [0, duration] con solape entre vecinos.

    Un archivo que entra entero en un chunk no se corta; un resto chico al
    final se absorbe en el anterior para no crear un chunk degenerado.
    """
    duration = float(duration)
    chunk_s = float(chunk_s)
    overlap_s = float(overlap_s)
    if duration <= 0:
        return []
    if chunk_s <= 0 or duration <= chunk_s:
        return [(0.0, duration)]
    step = chunk_s - overlap_s
    if step <= 0:
        # Solape >= chunk: no hay progreso posible; mejor entero.
        return [(0.0, duration)]
    chunks = []
    start = 0.0
    while start < duration:
        end = min(start + chunk_s, duration)
        chunks.append((start, end))
        start += step
    while len(chunks) > 1 and (chunks[-1][1] - chunks[-1][0]) < max(overlap_s, 1.0):
        prev_start, _ = chunks[-2]
        chunks[-2] = (prev_start, chunks[-1][1])
        chunks.pop()
    return chunks


def _label_at(turns, t):
    """Speaker que habla en el instante t, o None si hay silencio."""
    for turn in turns:
        if turn["start"] <= t < turn["end"]:
            return turn["speaker"]
    return None


def match_speakers(turns_a, turns_b, t0, t1, step=0.1):
    """Acuerdo frame a frame en [t0, t1): {label_b: label_a}, uno a uno.

    Ambos listados son turnos de la MISMA zona de audio (la superposición de
    dos chunks) con labels locales independientes. Sólo cuentan los frames
    donde AMBOS dicen que hay habla; el emparejamiento es greedy por
    acuerdo, sin colapsar dos labels de B al mismo de A.
    """
    from collections import Counter

    counts = Counter()
    n = int(round((float(t1) - float(t0)) / step))
    for i in range(n):
        t = float(t0) + i * step
        label_a = _label_at(turns_a, t)
        if label_a is None:
            continue
        label_b = _label_at(turns_b, t)
        if label_b is None:
            continue
        counts[(label_a, label_b)] += 1

    mapping = {}
    used_a = set()
    for (label_a, label_b), _ in counts.most_common():
        if label_b in mapping or label_a in used_a:
            continue
        mapping[label_b] = label_a
        used_a.add(label_a)
    return mapping


def stitch_turns(prev, new, cut):
    """Concatena turnos de chunks vecinos recortando ambos lados en `cut`.

    `cut` es el punto medio del solape: `prev` conserva todo lo anterior y
    `new` todo lo posterior, sin duplicado ni hueco en la frontera.
    """
    out = []
    for turn in prev:
        if turn["end"] <= cut:
            out.append(turn)
        elif turn["start"] < cut:
            out.append({**turn, "end": cut})
    for turn in new:
        if turn["start"] >= cut:
            out.append(turn)
        elif turn["end"] > cut:
            out.append({**turn, "start": cut})
    out.sort(key=lambda turn: (turn["start"], turn["end"]))
    return out


def renumber(turns):
    """Renombra labels a SPEAKER_00, SPEAKER_01… por orden de primera aparición."""
    mapping = {}
    for turn in turns:
        speaker = turn["speaker"]
        if speaker not in mapping:
            mapping[speaker] = f"SPEAKER_{len(mapping):02d}"
    return [{**turn, "speaker": mapping[turn["speaker"]]} for turn in turns]
