package com.notasia.clone

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class StatusFlowTest {

  @Test
  fun `estados en curso devuelven true`() {
    assertTrue(isServerProcessing("summarizing"))
    assertTrue(isServerProcessing("transcribing"))
    assertTrue(isServerProcessing("queued"))
  }

  @Test
  fun `estados terminales devuelven false`() {
    assertFalse(isServerProcessing("ready"))
    assertFalse(isServerProcessing("error"))
    assertFalse(isServerProcessing(""))
  }

  // --- pendingServerIds: qué notas hay que volver a seguir al hacer refresh --
  // El job corre en el backend: aunque la app se mate o pase a segundo plano,
  // al volver hay que retomar el polling en vez de dejar la card muriendo.

  @Test
  fun `pendingServerIds sólo devuelve las notas con trabajo vivo en el servidor`() {
    val items = listOf(
      RecordingDto(id = "srv-a", status = "summarizing"),
      RecordingDto(id = "srv-b", status = "queued"),
      RecordingDto(id = "srv-c", status = "transcribing"),
      RecordingDto(id = "srv-d", status = "ready"),
      RecordingDto(id = "srv-e", status = "error"),
      RecordingDto(id = "srv-f", status = null),
    )

    assertEquals(listOf("srv-a", "srv-b", "srv-c"), pendingServerIds(items))
  }

  @Test
  fun `pendingServerIds resuelve el id real de cada tipo de nota`() {
    val items = listOf(
      // Nota local con copia en el servidor: el id real es serverId.
      RecordingDto(id = "local-1", localId = "local-1", serverId = "srv-x", status = "summarizing"),
      // Nota pura de servidor: serverId no se setea, el id real está en id.
      RecordingDto(id = "srv-y", status = "queued"),
      // Nota sólo local: no hay servidor al que volver a consultar.
      RecordingDto(id = "local-2", localId = "local-2", status = "summarizing"),
    )

    assertEquals(listOf("srv-x", "srv-y"), pendingServerIds(items))
  }

  @Test
  fun `pendingServerIds queda vacío cuando nada está procesando`() {
    assertEquals(emptyList<String>(), pendingServerIds(emptyList()))
    assertEquals(
      emptyList<String>(),
      pendingServerIds(listOf(RecordingDto(id = "srv-a", status = "ready"))),
    )
  }
}
