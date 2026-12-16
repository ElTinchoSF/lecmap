package com.notasia.clone

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ImportMimeTest {

  // Espejo del whitelist del backend (MIME_BY_EXT en backend/src/index.js):
  // si los dos listados se separan, el backend rechaza con 400 el archivo que
  // el cliente dejó pasar.

  @Test
  fun `las diez extensiones del backend son soportadas`() {
    val backend = listOf("wav", "mp3", "m4a", "mp4", "aac", "ogg", "oga", "opus", "flac", "webm")
    backend.forEach { ext -> assertTrue(".$ext", isSupportedAudioExt("clase.$ext")) }
  }

  @Test
  fun `extensiones desconocidas y sin extensión no son soportadas`() {
    assertFalse(isSupportedAudioExt("clase.txt"))
    assertFalse(isSupportedAudioExt("clase.MP3.bak"))
    assertFalse(isSupportedAudioExt("sinextension"))
    assertFalse(isSupportedAudioExt(""))
  }

  @Test
  fun `la validación ignora mayúsculas`() {
    assertTrue(isSupportedAudioExt("CLASE.MP3"))
    assertTrue(isSupportedAudioExt("clase.M4A"))
  }

  @Test
  fun `mimeForExt mapea cada extensión del backend a su content-type`() {
    assertEquals("audio/wav", mimeForExt("a.wav"))
    assertEquals("audio/mpeg", mimeForExt("a.mp3"))
    assertEquals("audio/mp4", mimeForExt("a.m4a"))
    assertEquals("audio/mp4", mimeForExt("a.mp4"))
    assertEquals("audio/aac", mimeForExt("a.aac"))
    assertEquals("audio/ogg", mimeForExt("a.ogg"))
    assertEquals("audio/ogg", mimeForExt("a.oga"))
    assertEquals("audio/ogg", mimeForExt("a.opus"))
    assertEquals("audio/flac", mimeForExt("a.flac"))
    assertEquals("audio/webm", mimeForExt("a.webm"))
  }

  @Test
  fun `mimeForExt sin extension conocida cae en audio mp4 (default de grabacion)`() {
    // Las grabaciones de la app son .m4a; el fallback cubre nombres raros sin
    // romper el multipart (el backend valida la extensión, no el content-type).
    assertEquals("audio/mp4", mimeForExt("nota"))
    assertEquals("audio/mp4", mimeForExt("nota.xyz"))
  }

  @Test
  fun `el límite de importación es 100 MB (WORKER_MAX_MB de prod)`() {
    assertEquals(100, MAX_IMPORT_MB)
  }
}
