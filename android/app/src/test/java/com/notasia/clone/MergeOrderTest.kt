package com.notasia.clone

import org.junit.Assert.assertEquals
import org.junit.Test

class MergeOrderTest {

  private fun local(id: String, title: String, createdAt: Long) = LocalNote(
    localId = id, title = title, createdAt = createdAt,
  )

  // El backend manda ISO8601 (string) — el formato real del wire.
  private fun server(id: String, title: String, createdAt: String?) = RecordingDto(
    id = id, title = title, createdAt = createdAt,
  )

  @Test
  fun `la nota nueva del servidor queda primera aunque no tenga copia local`() {
    // El bug reportado: ACG (creada en la web, sin fila local en el celu)
    // quedaba al FINAL de la lista y no se veía en el celular.
    // Mezcla los dos formatos que conviven: ISO del backend y epoch de las
    // notas locales armadas por toDto.
    val locals = listOf(
      local("l1", "grabación vieja del celu", 1_765_000_000_000),
      local("l2", "grabación reciente del celu", 1_765_900_000_000),
    )
    val serverNotes = listOf(
      server("s1", "ACG - Unidad IV (web)", "2026-12-19T10:00:00.000Z"),
      server("s2", "otra del servidor", "2025-01-01T00:00:00.000Z"),
    )

    val out = merge(locals, serverNotes)

    assertEquals(listOf("s1", "l2", "l1", "s2"), out.map { it.id })
  }

  @Test
  fun `la nota mezclada conserva la fecha del servidor`() {
    val iso = "2026-12-19T10:00:00.000Z"
    val l = local("l1", "nota", 1_000).copy(serverId = "s1")
    val s = server("s1", "nota", iso)

    val out = merge(listOf(l), listOf(s))

    assertEquals(listOf("s1"), out.map { it.id })
    assertEquals(iso, out[0].createdAt)
  }

  @Test
  fun `sin fechas el orden estable no rompe nada`() {
    val out = merge(
      listOf(local("l1", "s/f", 0)),
      listOf(server("s1", "s/f", null)),
    )

    assertEquals(setOf("l1", "s1"), out.map { it.id }.toSet())
  }

  @Test
  fun `createdAt del backend como string ISO no truena el orden`() {
    // Regresión del logout en cadena: createdAt tipado como Long hacía
    // JsonSyntaxException al parsear el ISO del backend.
    val out = merge(
      listOf(local("l1", "local", 1_765_000_000_000)),
      listOf(server("s1", "nueva", "2026-12-19T10:00:00.000Z")),
    )

    assertEquals("s1", out[0].id)
    assertEquals("2026-12-19T10:00:00.000Z", out[0].createdAt)
  }
}
