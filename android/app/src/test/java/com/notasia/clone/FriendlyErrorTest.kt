package com.notasia.clone

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import retrofit2.HttpException
import retrofit2.Response
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

/**
 * Regression tests for the analyze error-handling fixes:
 * - network failures must show localized Spanish messages (never raw
 *   English platform text like "Unable to resolve host ...");
 * - HTTP 401/429 keep their existing messages;
 * - analyze errors persist to the card only when the note already exists
 *   on the server (otherwise the card error would never be cleared).
 */
class FriendlyErrorTest {

  @Test
  fun `unknown host shows spanish network message not raw english`() {
    val msg = friendly(UnknownHostException("Unable to resolve host api.lecmap.app"))
    assertFalse(msg, msg.contains("Unable to resolve"))
    assertTrue(msg, msg.contains("internet") || msg.contains("conexión"))
  }

  @Test
  fun `socket timeout shows spanish timeout message`() {
    val msg = friendly(SocketTimeoutException("timeout"))
    assertFalse(msg, msg.contains("timeout"))
    assertTrue(msg, msg.contains("tardó") || msg.contains("responder"))
  }

  @Test
  fun `generic io exception shows spanish connection message`() {
    val msg = friendly(IOException("Failed to connect to api.lecmap.app"))
    assertFalse(msg, msg.contains("Failed to connect"))
    assertTrue(msg, msg.contains("conectar") || msg.contains("conexión"))
  }

  @Test
  fun `http 401 keeps the session expired message`() {
    val e = HttpException(Response.error<Unit>(401, "".toResponseBody()))
    assertEquals("Sesión expirada. Volvé a iniciar sesión.", friendly(e))
  }

  @Test
  fun `http 429 prefers the server error message`() {
    val body = """{"error":"Cuota de audio diaria agotada"}"""
      .toResponseBody("application/json".toMediaType())
    val e = HttpException(Response.error<Unit>(429, body))
    assertEquals("Cuota de audio diaria agotada", friendly(e))
  }

  @Test
  fun `http 429 without body falls back to the default spanish message`() {
    val e = HttpException(Response.error<Unit>(429, "".toResponseBody()))
    val msg = friendly(e)
    assertTrue(msg, msg.contains("Demasiadas solicitudes"))
  }

  @Test
  fun `plain exception keeps its own message`() {
    assertEquals("boom", friendly(IllegalStateException("boom")))
  }

  @Test
  fun `blank message falls back to the class name`() {
    assertEquals("RuntimeException", friendly(RuntimeException("  ")))
  }

  @Test
  fun `error without serverId is not persisted to the card`() {
    assertFalse(shouldPersistAnalyzeError(null))
  }

  @Test
  fun `error with serverId is persisted to the card`() {
    assertTrue(shouldPersistAnalyzeError("srv-123"))
  }
}
