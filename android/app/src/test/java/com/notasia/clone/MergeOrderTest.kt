package com.notasia.clone

import org.junit.Assert.assertEquals
import org.junit.Test

class MergeOrderTest {

  private fun local(id: String, title: String, createdAt: Long) = LocalNote(
    localId = id, title = title, createdAt = createdAt,
  )

  private fun server(id: String, title: String, createdAt: Long) = RecordingDto(
    id = id, title = title, createdAt = createdAt,
  )

  @Test
  fun `la nota nueva del servidor queda primera aunque no tenga copia local`() {
    // El bug reportado: ACG (creada en la web, sin fila local en el celu)
    // quedaba al FINAL de la lista y no se veía en el celular.
    val locals = listOf(
      local("l1", "grabación vieja del celu", 1_000),
      local("l2", "grabación reciente del celu", 5_000),
    )
    val serverNotes = listOf(
      server("s1", "ACG - Unidad IV (web)", 9_000),
      server("s2", "otra del servidor", 500),
    )

    val out = merge(locals, serverNotes)

    assertEquals(listOf("s1", "l2", "l1", "s2"), out.map { it.id })
  }

  @Test
  fun `la nota mezclada conserva la fecha del servidor`() {
    val l = local("l1", "nota", 1_000).copy(serverId = "s1")
    val s = server("s1", "nota", 9_000)

    val out = merge(listOf(l), listOf(s))

    assertEquals(listOf("s1"), out.map { it.id })
    assertEquals(9_000L, out[0].createdAt)
  }

  @Test
  fun `sin fechas el orden estable no rompe nada`() {
    val out = merge(
      listOf(local("l1", "s/f", 0)),
      listOf(server("s1", "s/f", 0)),
    )

    assertEquals(setOf("l1", "s1"), out.map { it.id }.toSet())
  }
}
