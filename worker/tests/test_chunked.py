# Diarización por chunks: funciones puras del plan de cortes, alineación de
# labels entre chunks (acuerdo de frames en el solape) y costura de turnos.
# Sin modelos ni ffmpeg: la integración con diarize() vive en pipeline.py.
from worker.chunked import match_speakers, plan_chunks, renumber, stitch_turns


def _turn(start, end, speaker):
    return {"start": float(start), "end": float(end), "speaker": speaker}


# --- plan_chunks -----------------------------------------------------------

def test_plan_corto_va_entero():
    assert plan_chunks(120.0) == [(0.0, 120.0)]


def test_plan_cubre_la_linea_con_solape():
    duration = 5580.0  # 93 min (clase real de GIU)
    chunks = plan_chunks(duration, chunk_s=600.0, overlap_s=60.0)

    assert chunks[0] == (0.0, 600.0)
    assert chunks[-1][1] == duration
    # cada chunk arranca con solape respecto del anterior
    for (a_start, a_end), (b_start, b_end) in zip(chunks, chunks[1:]):
        assert b_start < a_end
        assert a_end - b_start == 60.0
        assert b_end > b_start
    # sin chunks minúsculos: el resto chico se absorbe en el anterior
    assert all((e - s) >= 60.0 for s, e in chunks)


def test_plan_tail_minimo_se_absorbe():
    # 625s con chunks de600: el "resto" de25s no genera un chunk solo
    chunks = plan_chunks(625.0, chunk_s=600.0, overlap_s=60.0)
    assert chunks[-1][1] == 625.0
    assert all((e - s) >= 60.0 for s, e in chunks)


def test_plan_solape_mayor_que_chunk_no_revienta():
    chunks = plan_chunks(50.0, chunk_s=60.0, overlap_s=40.0)
    assert chunks == [(0.0, 50.0)]


# --- match_speakers --------------------------------------------------------

def test_match_labels_intercambiados_entre_chunks():
    # La misma zona de solape (0-60s) diarizada dos veces: en el chunk A,
    # SPEAKER_00 habla primero; en el B los nombres locales están invertidos.
    turns_a = [_turn(0, 30, "SPEAKER_00"), _turn(30, 60, "SPEAKER_01")]
    turns_b = [_turn(0, 30, "SPEAKER_01"), _turn(30, 60, "SPEAKER_00")]

    mapping = match_speakers(turns_a, turns_b, 0.0, 60.0)

    assert mapping == {"SPEAKER_01": "SPEAKER_00", "SPEAKER_00": "SPEAKER_01"}


def test_match_ignora_frames_de_silencio():
    # Sólo hay acuerdo cuando AMBOS chunks dicen que hay habla.
    turns_a = [_turn(10, 20, "SPEAKER_00")]
    turns_b = [_turn(50, 55, "SPEAKER_00")]  # distinto tiempo: silencio en A

    mapping = match_speakers(turns_a, turns_b, 0.0, 60.0)

    assert mapping == {}


def test_match_hablante_del_chunk_b_sin_contraparte_no_mapea():
    # SPEAKER_02 de B no habló en la zona de solape → no tiene par en A.
    turns_a = [_turn(0, 60, "SPEAKER_00")]
    turns_b = [_turn(0, 60, "SPEAKER_00"), _turn(70, 90, "SPEAKER_02")]

    mapping = match_speakers(turns_a, turns_b, 0.0, 60.0)

    assert mapping == {"SPEAKER_00": "SPEAKER_00"}
    assert "SPEAKER_02" not in mapping


def test_match_es_uno_a_uno():
    # Dos hablantes de B no pueden colapsar al mismo de A.
    turns_a = [_turn(0, 30, "SPEAKER_00"), _turn(30, 60, "SPEAKER_01")]
    turns_b = [_turn(0, 60, "SPEAKER_00")]  # B mezcló todo en un solo label

    mapping = match_speakers(turns_a, turns_b, 0.0, 60.0)

    assert len(mapping) == 1
    assert len(set(mapping.values())) == 1


# --- stitch_turns ----------------------------------------------------------

def test_stitch_recorta_en_el_punto_medio():
    prev = [_turn(0, 50, "SPEAKER_00")]
    new = [_turn(40, 80, "SPEAKER_00"), _turn(80, 90, "SPEAKER_01")]
    # solape [40,50] → cut = 45

    out = stitch_turns(prev, new, cut=45.0)

    assert out == [
        _turn(0, 45, "SPEAKER_00"),
        _turn(45, 80, "SPEAKER_00"),
        _turn(80, 90, "SPEAKER_01"),
    ]


def test_stitch_descarta_turnos_enteramente_del_otro_lado():
    prev = [_turn(0, 44, "SPEAKER_00")]
    new = [_turn(46, 60, "SPEAKER_01")]  # no cruza el cut=45

    out = stitch_turns(prev, new, cut=45.0)

    assert out == [_turn(0, 44, "SPEAKER_00"), _turn(46, 60, "SPEAKER_01")]


# --- renumber --------------------------------------------------------------

def test_renumber_por_primera_aparicion():
    turns = [
        _turn(0, 10, "SPEAKER_07"),
        _turn(10, 20, "custom#c1"),
        _turn(20, 30, "SPEAKER_07"),
    ]

    out = renumber(turns)

    assert [t["speaker"] for t in out] == ["SPEAKER_00", "SPEAKER_01", "SPEAKER_00"]
