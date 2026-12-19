package com.notasia.clone

import android.app.Application
import android.content.Context
import android.content.Intent
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import com.google.gson.JsonParser
import retrofit2.HttpException
import java.io.File
import java.io.IOException

// Estados del servidor que indican que el trabajo sigue en curso; cualquier
// otro estado (ready, error, …) es terminal y cierra el banner de espera.
fun isServerProcessing(status: String?): Boolean =
  status == "summarizing" || status == "transcribing" || status == "queued"

// Espejo de MIME_BY_EXT del backend (backend/src/index.js): la extensión del
// nombre decide la validez y el content-type del multipart.
private val MIME_BY_EXT = mapOf(
  "wav" to "audio/wav",
  "mp3" to "audio/mpeg",
  "m4a" to "audio/mp4",
  "mp4" to "audio/mp4",
  "aac" to "audio/aac",
  "ogg" to "audio/ogg",
  "oga" to "audio/ogg",
  "opus" to "audio/ogg",
  "flac" to "audio/flac",
  "webm" to "audio/webm",
)

/** Content-type del multipart a partir del nombre del archivo. */
fun mimeForExt(name: String): String =
  MIME_BY_EXT[name.substringAfterLast('.', "").lowercase()] ?: "audio/mp4"

/** true si la extensión es una que el backend acepta en POST /recordings. */
fun isSupportedAudioExt(name: String): Boolean =
  name.substringAfterLast('.', "").lowercase() in MIME_BY_EXT

// El worker de prod rechaza archivos de más de 100 MB (WORKER_MAX_MB):
// conviene frenar en el cliente antes que fallar recién al transcribir.
const val MAX_IMPORT_MB = 100

/** Fallo propio de la importación, con mensaje listo para mostrar al usuario. */
class ImportAudioException(message: String) : Exception(message)

/**
 * Id real del servidor de una nota. En el merge, las notas locales traen
 * `serverId`; las puras de servidor lo tienen en `id` (el mismo criterio que
 * usaba el Detail de MainActivity).
 */
fun serverIdOf(d: RecordingDto): String? =
  d.serverId ?: d.id?.takeIf { d.localId == null }

/**
 * Notas cuyo análisis sigue vivo en el servidor: las candidatas a retomar el
 * seguimiento cuando entra un refresh. El job corre en el backend — si la app
 * se mata o queda freezada en segundo plano, al volver hay que seguirlo.
 */
fun pendingServerIds(items: List<RecordingDto>): List<String> =
  items.mapNotNull { d -> serverIdOf(d)?.takeIf { isServerProcessing(d.status) } }

class AppViewModel(app: Application) : AndroidViewModel(app) {
  // Se conserva la clave "notas_ia" para no perder el servidor ya configurado.
  private val prefs = app.getSharedPreferences("notas_ia", Context.MODE_PRIVATE)
  private val store = LocalStore(app)

  // ---------- Auth state ----------
  var authLoading by mutableStateOf(true)
    private set
  var isLoggedIn by mutableStateOf(false)
    private set
  var userEmail by mutableStateOf(prefs.getString("auth_email", "") ?: "")
    private set
  var authError by mutableStateOf<String?>(null)
    private set

  // S1: true mientras se valida la sesión guardada en el arranque; el gate
  // muestra el splash (nunca la app) hasta que refresh() resuelva.
  var initialSessionCheck by mutableStateOf(false)
    private set

  private var accessToken = prefs.getString("auth_access_token", "") ?: ""
  private var refreshToken = prefs.getString("auth_refresh_token", "") ?: ""

  init {
    // Configurar Supabase desde SharedPreferences (se setea en la primera corrida
    // o desde Ajustes). Si no está configurado, la app funciona sin auth.
    val sbUrl = prefs.getString("supabase_url", "") ?: ""
    val sbKey = prefs.getString("supabase_anon_key", "") ?: ""
    if (sbUrl.isNotEmpty() && sbKey.isNotEmpty()) {
      SupabaseAuth.config = SupabaseConfig(sbUrl, sbKey)
    }
    if (accessToken.isNotEmpty()) {
      // S1: no se asume la sesión abierta: el splash cubre hasta que refresh()
      // confirme si el token sigue vivo (si no, Login antes que la app).
      // Un SOLO camino de refresh: refresh() valida y rota en 401. Antes aquí
      // corría otro tryRefreshToken() en paralelo y el doble uso del refresh
      // token rotativo hacía fallar la validación → logout sin sesión muerta.
      initialSessionCheck = true
      Net.apiToken = accessToken
      android.util.Log.d("SessionFlow", "init: stored tokens → validation via refresh()")
    } else {
      Net.apiToken = ""
      android.util.Log.d("SessionFlow", "init: no stored tokens → Login first")
    }
    authLoading = false
  }

  var list by mutableStateOf<List<RecordingDto>>(emptyList())
    private set
  var selected by mutableStateOf<RecordingDto?>(null)
    private set
  var query by mutableStateOf("")
  var answer by mutableStateOf("")
  var busy by mutableStateOf(false)
    private set
  var error by mutableStateOf<String?>(null)
  var pendingDelete by mutableStateOf<RecordingDto?>(null)
    private set
  var pendingRelease by mutableStateOf<RecordingDto?>(null)
    private set

  /**
   * serverId cuyo detalle se está cargando del servidor (S8): mientras es
   * distinto de null, la tarjeta correspondiente muestra "Cargando nota…".
   */
  var loadingNoteId by mutableStateOf<String?>(null)
    private set

  var serverUrl by mutableStateOf(
    Net.normalize(prefs.getString("server_url", Net.DEFAULT_BASE_URL) ?: Net.DEFAULT_BASE_URL)
  )
    private set

  private val api get() = Net.api(serverUrl)

  /**
   * Guarda la URL del servidor. Devuelve null si quedó guardada, o el motivo
   * del rechazo si la URL no es válida (en ese caso no se persiste nada).
   */
  fun updateServerUrl(url: String): String? {
    val normalized = when (val checked = Net.check(url)) {
      is ServerUrl.Valid -> checked.url
      is ServerUrl.Invalid -> return checked.reason
    }
    serverUrl = normalized
    prefs.edit()
      .putString("server_url", normalized)
      .apply()
    error = null
    selected = null
    refresh()
    return null
  }

  fun search() = refresh()

  // ---------- Auth methods ----------

  fun signIn(email: String, password: String) {
    viewModelScope.launch {
      authLoading = true
      authError = null
      try {
        val res = withContext(Dispatchers.IO) {
          SupabaseAuth.signIn(email.trim(), password)
        }
        persistAuth(res)
      } catch (e: Exception) {
        authError = e.message ?: "Error al iniciar sesión"
      } finally {
        authLoading = false
      }
    }
  }

  fun signUp(email: String, password: String) {
    viewModelScope.launch {
      authLoading = true
      authError = null
      try {
        val res = withContext(Dispatchers.IO) {
          SupabaseAuth.signUp(email.trim(), password)
        }
        persistAuth(res)
      } catch (e: Exception) {
        authError = e.message ?: "Error al crear la cuenta"
      } finally {
        authLoading = false
      }
    }
  }

  /**
   * S3: Continuar con Google — abre el authorize de Supabase en el navegador
   * con flujo PKCE. El callback vuelve por deep link
   * (com.notasia.clone://login-callback) a handleOAuthCallback().
   */
  fun signInWithGoogle() {
    val cfg = SupabaseAuth.config ?: run {
      authError = "Supabase no configurado"
      return
    }
    authError = null
    val verifier = randomCodeVerifier()
    prefs.edit().putString("pkce_verifier", verifier).apply()
    val base = if (cfg.url.endsWith("/")) cfg.url.dropLast(1) else cfg.url
    val redirect = "com.notasia.clone://login-callback"
    val url = "$base/auth/v1/authorize" +
      "?provider=google" +
      "&redirect_to=${Uri.encode(redirect)}" +
      "&code_challenge=${Uri.encode(codeChallengeS256(verifier))}" +
      "&code_challenge_method=s256"
    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
      getApplication<Application>().startActivity(intent)
    } catch (_: Exception) {
      authError = "No se pudo abrir el navegador"
    }
  }

  /**
   * S3: cierra el OAuth de Google — intercambia el `code` del callback por la
   * sesión (PKCE), o expone el error/cancelación en la pantalla de login.
   */
  fun handleOAuthCallback(code: String?, error: String?) {
    if (code == null) {
      authError = error ?: "Login con Google cancelado"
      return
    }
    val verifier = prefs.getString("pkce_verifier", "") ?: ""
    if (verifier.isEmpty()) {
      authError = "Sesión de Google inválida — probá de nuevo"
      return
    }
    viewModelScope.launch {
      authLoading = true
      try {
        val res = withContext(Dispatchers.IO) {
          SupabaseAuth.pkceExchange(code, verifier)
        }
        prefs.edit().remove("pkce_verifier").apply()
        persistAuth(res)
      } catch (e: Exception) {
        authError = e.message ?: "No se pudo completar el login con Google"
      } finally {
        authLoading = false
      }
    }
  }

  private fun randomCodeVerifier(): String {
    val bytes = ByteArray(64).also { java.security.SecureRandom().nextBytes(it) }
    return android.util.Base64.encodeToString(
      bytes,
      android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING,
    )
  }

  private fun codeChallengeS256(verifier: String): String {
    val digest = java.security.MessageDigest.getInstance("SHA256")
      .digest(verifier.toByteArray(Charsets.US_ASCII))
    return android.util.Base64.encodeToString(
      digest,
      android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING,
    )
  }

  fun signOut() {
    viewModelScope.launch {
      val token = accessToken
      withContext(Dispatchers.IO) { SupabaseAuth.signOut(token) }
      accessToken = ""
      refreshToken = ""
      isLoggedIn = false
      userEmail = ""
      Net.apiToken = ""
      prefs.edit()
        .remove("auth_access_token")
        .remove("auth_refresh_token")
        .remove("auth_email")
        .apply()
      list = emptyList()
      selected = null
    }
  }

  /** Configura Supabase (URL + anon key). Se llama desde Ajustes o al iniciar. */
  fun configureSupabase(url: String, anonKey: String) {
    val cleanUrl = url.trim().let { if (it.endsWith("/")) it else "$it/" }
    SupabaseAuth.config = SupabaseConfig(cleanUrl, anonKey.trim())
    prefs.edit()
      .putString("supabase_url", cleanUrl)
      .putString("supabase_anon_key", anonKey.trim())
      .apply()
  }

  private fun persistAuth(res: AuthRes) {
    accessToken = res.accessToken
    refreshToken = res.refreshToken
    isLoggedIn = true
    userEmail = res.user?.email ?: ""
    Net.apiToken = accessToken
    prefs.edit()
      .putString("auth_access_token", accessToken)
      .putString("auth_refresh_token", refreshToken)
      .putString("auth_email", userEmail)
      .apply()
    // Punto 2: tras cualquier login (email o Google) el AuthSplash cubre el
    // delay hasta que refresh() cargue las RecordingCards — persistAuth ya
    // dispara refresh() abajo, y su finally baja esta bandera.
    initialSessionCheck = true
    refresh()
  }

  private suspend fun tryRefreshToken(): Boolean {
    if (refreshToken.isEmpty()) return false
    return try {
      val res = withContext(Dispatchers.IO) {
        SupabaseAuth.refresh(refreshToken)
      }
      accessToken = res.accessToken
      refreshToken = res.refreshToken
      Net.apiToken = accessToken
      prefs.edit()
        .putString("auth_access_token", accessToken)
        .putString("auth_refresh_token", refreshToken)
        .apply()
      android.util.Log.d("SessionFlow", "tryRefreshToken OK")
      true
    } catch (e: Exception) {
      android.util.Log.d("SessionFlow", "tryRefreshToken FAILED: ${e.message}")
      false
    }
  }

  private var refreshInFlight = false
  private var refreshQueued = false

  /**
   * Lista las notas locales y las del servidor. La copia local es la fuente
   * para el audio; el servidor aporta transcripción, resumen y mapa.
   * Anti-reentrancia (S1): al abrir se dispara dos veces (LaunchedEffect +
   * ON_RESUME); con refresh token rotativo, dos refresh concurrentes hacen
   * fallar la validación y cerrar la sesión sin que esté muerta. Si hay uno
   * en vuelo, se encola UNO solo que corre al terminar.
   */
  fun refresh() {
    if (refreshInFlight) {
      refreshQueued = true
      return
    }
    refreshInFlight = true
    viewModelScope.launch {
      // .m4a huérfanos (proceso muerto a mitad de grabación) vuelven como notas.
      withContext(Dispatchers.IO) { store.recoverOrphans() }
      try {
        val server = withContext(Dispatchers.IO) { api.list(query).items }
        withContext(Dispatchers.IO) {
          for (dto in server) dto.id?.let { store.updateFromServer(it, dto) }
        }
        val locals = withContext(Dispatchers.IO) { store.list() }
        list = merge(locals, server)
        error = null
        // B: notas que siguen procesándose en el servidor → seguimiento nuevo.
        resumePendingAnalysis(list)
        // S1: una lista del servidor con el token guardado valida la sesión.
        if (accessToken.isNotEmpty()) isLoggedIn = true
      } catch (e: Exception) {
        val locals = withContext(Dispatchers.IO) { store.list() }
        list = merge(locals, emptyList())
        if (e is HttpException && e.code() == 401) {
          // Token expirado: intentar refresh y reintentar una vez.
          android.util.Log.d("SessionFlow", "refresh(): 401 from list → tryRefreshToken…")
          val refreshed = tryRefreshToken()
          android.util.Log.d("SessionFlow", "refresh(): tryRefreshToken=$refreshed")
          if (refreshed) {
              try {
                val server = withContext(Dispatchers.IO) { api.list(query).items }
                withContext(Dispatchers.IO) {
                  for (dto in server) dto.id?.let { store.updateFromServer(it, dto) }
                }
                val locals2 = withContext(Dispatchers.IO) { store.list() }
                list = merge(locals2, server)
                error = null
                resumePendingAnalysis(list)
                // S1: el refresh del token revalida la sesión.
                if (accessToken.isNotEmpty()) isLoggedIn = true
                return@launch
              } catch (e: Exception) {
                // Sólo un401 en el reintento significa sesión muerta de
                // verdad. Cualquier otro fallo (parseo, DB) NO debe tirar la
                // sesión al login — se muestra el error y se respeta la
                // sesión que acaba de validar el refresh.
                if (e !is HttpException || e.code() != 401) {
                  if (accessToken.isNotEmpty()) isLoggedIn = true
                  error = friendly(e)
                  return@launch
                }
                //401 en el reintento → cae al manejo de sesión inválida de abajo.
              }
          }
          // Sesión inválida: volver al login. S1: nunca con grabación activa —
          // si al terminar la toma sigue inválida, el refresh post-grabación
          // (savedLocalId) la cierra recién ahí.
          if (!RecordingState.isRecording && !RecordingState.isPaused) {
            android.util.Log.d("SessionFlow", "refresh(): session invalid → Login")
            isLoggedIn = false
            Net.apiToken = ""
          } else {
            android.util.Log.d("SessionFlow", "refresh(): 401 but recording → session kept open")
          }
        } else {
          // S1: sin red u otro error no invalida la sesión guardada.
          if (accessToken.isNotEmpty()) isLoggedIn = true
          if (locals.isEmpty()) error = friendly(e)
        }
      } finally {
        // S1: el splash termina con la primera resolución de refresh().
        if (initialSessionCheck) initialSessionCheck = false
        refreshInFlight = false
        if (refreshQueued) {
          refreshQueued = false
          refresh()
        }
      }
    }
  }

  /**
   * serverIds con un seguimiento de análisis en curso: evita duplicar el
   * polling cuando refresh() y un analyze()/summarize() en vuelo miran la
   * misma nota.
   */
  private val watchingIds = mutableSetOf<String>()

  /**
   * Retoma el seguimiento de las notas que siguen procesándose en el
   * servidor. Es lo que hace que el análisis "sobreviva" a que el usuario
   * cierre la app o el sistema mate el proceso: el job no se detiene en el
   * backend, y acá la app vuelve a mirarlo en cuanto hay un refresh
   * (arranque, ON_RESUME). Sólo actualiza la store y la lista — no toca
   * `busy`, `selected` ni `error`, porque no es una acción del usuario.
   */
  private fun resumePendingAnalysis(items: List<RecordingDto>) {
    for (sid in pendingServerIds(items)) {
      if (!watchingIds.add(sid)) continue
      viewModelScope.launch {
        try {
          val d = withContext(Dispatchers.IO) { awaitTerminal(sid) }
          withContext(Dispatchers.IO) { store.updateFromServer(sid, d) }
          refresh()
        } catch (e: Exception) {
          android.util.Log.w("AnalysisResume", "seguimiento de $sid terminó: ${e.message}")
        } finally {
          watchingIds.remove(sid)
        }
      }
    }
  }

  /**
   * Polling neutro del seguimiento en background: espera el estado terminal
   * sin tocar la UI. Si el servidor no responde (la app está en segundo
   * plano y la red se corta), no aborta: reintenta hasta el deadline, igual
   * que awaitTranscribe/awaitSummary.
   */
  private suspend fun awaitTerminal(serverId: String): RecordingDto = withContext(Dispatchers.IO) {
    val deadline = System.currentTimeMillis() + 90 * 60_000
    var last: RecordingDto? = null
    var authRetries = 0
    while (System.currentTimeMillis() < deadline) {
      delay(3000)
      val d = try {
        api.get(serverId)
      } catch (he: HttpException) {
        // El token de acceso vence a las 24 h: sin esto el seguimiento moría
        // con un 401 y la card quedaba pegada en "Resumiendo…" con el
        // servidor ya en ready. El refresh lo manda refresh() (coalescea la
        // rotación del token — dos rotaciones concurrentes cierran la sesión);
        // acotado para no martillear si la sesión murió de verdad.
        if (he.code() == 401 && authRetries < 3) {
          authRetries++
          android.util.Log.w("AnalysisResume", "401 en seguimiento de $serverId → refresh (intento $authRetries)")
          refresh()
          delay(3_000)
          continue
        }
        throw he
      } catch (io: IOException) {
        continue
      }
      authRetries = 0
      last = d
      if (!isServerProcessing(d.status)) return@withContext d
    }
    last ?: api.get(serverId)
  }

  fun toggle(rec: RecordingDto) {
    if (selected?.id == rec.id) {
      close()
      return
    }
    val serverId = rec.serverId
    if (serverId == null) {
      selected = rec
      answer = ""
      return
    }
    loadingNoteId = serverId
    viewModelScope.launch {
      try {
        val detail = withContext(Dispatchers.IO) { api.get(serverId) }
        val local = withContext(Dispatchers.IO) { store.findByServerId(serverId) }
        selected = if (local != null) detail.withLocal(local) else detail
        answer = ""
      } catch (e: Exception) {
        if (!handleGone(e)) error = friendly(e)
      } finally {
        loadingNoteId = null
      }
    }
  }

  fun close() {
    selected = null
    answer = ""
  }

  /** S2: renombra la copia local de una nota recién guardada (sin servidor). */
  fun renameLocal(localId: String, newTitle: String) {
    viewModelScope.launch {
      try {
        withContext(Dispatchers.IO) { store.setTitle(localId, newTitle) }
        refresh()
      } catch (e: Exception) {
        error = friendly(e)
      }
    }
  }

  /** S4: renombra en el servidor (PATCH) y sincroniza la copia local y la lista. */
  fun renameServer(serverId: String, localId: String?, newTitle: String) {
    viewModelScope.launch {
      busy = true
      error = null
      try {
        val detail = withContext(Dispatchers.IO) { api.rename(serverId, RenameReq(newTitle)) }
        val finalTitle = detail.title ?: newTitle
        if (localId != null) {
          withContext(Dispatchers.IO) { store.setTitle(localId, finalTitle) }
        } else {
          withContext(Dispatchers.IO) { store.updateFromServer(serverId, detail) }
        }
        if (selected?.serverId == serverId) selected = selected?.copy(title = finalTitle)
        refresh()
      } catch (e: Exception) {
        if (!handleGone(e)) error = friendly(e)
      } finally {
        busy = false
      }
    }
  }

  /**
   * T9 (S3): renombra un hablante en el servidor (PATCH /recordings/:id/speakers)
   * y sincroniza la copia local. El server devuelve el recording con todos los
   * segmentos de ese hablante ya renombrados (overlay), no solo el editado.
   */
  fun renameSpeaker(serverId: String, from: String, to: String) {
    viewModelScope.launch {
      busy = true
      error = null
      try {
        val detail = withContext(Dispatchers.IO) {
          api.renameSpeaker(serverId, RenameSpeakerReq(from, to))
        }
        withContext(Dispatchers.IO) { store.updateFromServer(serverId, detail) }
        // Nota pura de servidor: serverId null, el id ES el id del server.
        val sel = selected
        if (sel != null && (sel.serverId == serverId || sel.id == serverId)) {
          selected = sel.copy(transcript = detail.transcript ?: sel.transcript)
        }
        refresh()
      } catch (e: Exception) {
        if (!handleGone(e)) error = friendly(e)
      } finally {
        busy = false
      }
    }
  }

  /**
   * S1: duración del archivo en segundos, para la cuota de audio diaria que
   * cobra el server. Si no se puede medir devuelve 0 y el server la estima
   * (ffprobe o bytes a 32 kbps). Decisión: el campo se manda siempre, aunque
   * dé 0 — es el server quien decide cómo resolverlo.
   */
  private fun durationSecondsOf(file: File): Int {
    val retriever = MediaMetadataRetriever()
    return try {
      retriever.setDataSource(file.absolutePath)
      val ms = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
      (ms / 1000).toInt()
    } catch (e: Exception) {
      0
    } finally {
      runCatching { retriever.release() }
    }
  }

  /** Parte multipart `duration` (texto plano, sin content-type). */
  private fun durationPartOf(file: File): MultipartBody.Part =
    MultipartBody.Part.createFormData(
      "duration",
      null,
      durationSecondsOf(file).toString().toRequestBody(null),
    )

  /**
   * Importa un archivo de audio externo (SAF): lo copia a filesDir con el
   * patrón `nota_<millis>.<ext>`, crea la nota local con status "local" y
   * ofrece el diálogo de nombre — el mismo camino que una grabación, para que
   * "Analizar" la suba y la procese con el pipeline existente.
   */
  fun importAudio(uri: Uri) {
    if (busy) return
    viewModelScope.launch {
      busy = true
      error = null
      try {
        val (file, title) = withContext(Dispatchers.IO) { copyImported(uri) }
        val millis = file.name.removePrefix("nota_").substringBefore('.').toLongOrNull()
          ?: System.currentTimeMillis()
        val localId = "local_$millis"
        withContext(Dispatchers.IO) {
          store.upsert(
            LocalNote(
              localId = localId,
              title = title,
              createdAt = millis,
              status = "local",
              audioFile = file.absolutePath,
            ),
          )
        }
        // Mismo canal que al detener una toma: el effect de la UI hace el
        // refresh y abre el diálogo de nombre con el título del archivo.
        RecordingState.pendingTitle = title
        RecordingState.pendingTitleImport = true
        RecordingState.savedLocalId = localId
      } catch (e: ImportAudioException) {
        error = e.message
      } catch (e: Exception) {
        error = "No se pudo importar el archivo: " + friendly(e)
      } finally {
        busy = false
      }
    }
  }

  /** Copia el Uri a filesDir validando extensión y tamaño. Corre en IO. */
  private fun copyImported(uri: Uri): Pair<File, String> {
    val app = getApplication<Application>()
    var displayName: String? = null
    var declaredSize: Long? = null
    app.contentResolver.query(uri, null, null, null, null)?.use { c ->
      val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
      val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
      if (c.moveToFirst()) {
        if (nameIdx >= 0 && !c.isNull(nameIdx)) displayName = c.getString(nameIdx)
        if (sizeIdx >= 0 && !c.isNull(sizeIdx)) declaredSize = c.getLong(sizeIdx)
      }
    }
    val name = displayName?.takeIf { it.isNotBlank() } ?: "audio"
    if (!isSupportedAudioExt(name)) {
      val ext = name.substringAfterLast('.', "")
      val shown = if (ext.isEmpty()) "" else " (.$ext)"
      throw ImportAudioException(
        "Formato no soportado$shown. Formatos válidos: ${MIME_BY_EXT.keys.joinToString(", ")}",
      )
    }
    val maxBytes = MAX_IMPORT_MB.toLong() * 1024 * 1024
    declaredSize?.let {
      if (it > maxBytes) throw ImportAudioException("El archivo supera el límite de $MAX_IMPORT_MB MB")
    }
    val ext = name.substringAfterLast('.').lowercase()
    val millis = System.currentTimeMillis()
    val dest = File(app.filesDir, "nota_$millis.$ext")
    val opened = app.contentResolver.openInputStream(uri)
      ?: throw ImportAudioException("No se pudo abrir el archivo")
    opened.use { input ->
      dest.outputStream().use { output -> input.copyTo(output) }
    }
    if (dest.length() == 0L) {
      dest.delete()
      throw ImportAudioException("El archivo está vacío")
    }
    if (dest.length() > maxBytes) {
      dest.delete()
      throw ImportAudioException("El archivo supera el límite de $MAX_IMPORT_MB MB")
    }
    val title = name.substringBeforeLast('.').ifBlank { "Nota importada" }
    return dest to title
  }

  fun transcribe() {
    val rec = selected ?: return
    val serverId = rec.serverId
    if (serverId == null) {
      analyze(rec)
      return
    }
    viewModelScope.launch {
      busy = true
      error = null
      try {
        val local = withContext(Dispatchers.IO) { store.findByServerId(serverId) }
        if (rec.audioPath == null && local?.audioFile != null) {
          val file = File(local.audioFile)
          if (file.exists()) {
            val part = MultipartBody.Part.createFormData(
              "audio", file.name, file.asRequestBody(mimeForExt(file.name).toMediaType())
            )
            withContext(Dispatchers.IO) { api.uploadAudio(serverId, part, durationPartOf(file)) }
          }
        }
        // 202: encolar si el SERVIDOR no tiene transcripción — la copia local
        // puede tener una vieja que el servidor no conoce. Polling hasta ready.
        val remote = withContext(Dispatchers.IO) { api.get(serverId) }
        if (remote.transcript.isNullOrEmpty()) {
          withContext(Dispatchers.IO) { api.transcribe(serverId) }
        }
        awaitTranscribe(serverId)
        val detail = withContext(Dispatchers.IO) { api.get(serverId) }
        store.updateFromServer(serverId, detail)
        selected = store.findByServerId(serverId)?.let { detail.withLocal(it) } ?: detail
        refresh()
      } catch (e: Exception) {
        if (!handleGone(e)) error = friendly(e)
      } finally {
        busy = false
      }
    }
  }

  fun summarize() {
    val rec = selected ?: return
    val serverId = rec.serverId
    if (serverId == null) {
      analyze(rec)
      return
    }
    viewModelScope.launch {
      busy = true
      error = null
      // B: un refresh durante el resumen no debe duplicar el seguimiento.
      watchingIds.add(serverId)
      try {
        val started = withContext(Dispatchers.IO) { api.summarize(serverId, SummarizeReq()) }
        if (started.status == "summarizing") {
          selected = selected?.copy(status = "summarizing")
          list = list.map { if (it.serverId == serverId) it.copy(status = "summarizing", error = null) else it }
        }
        val detail = if (started.status == "summarizing" || started.summary.isNullOrBlank()) {
          awaitSummary(serverId)
        } else {
          started
        }
        store.updateFromServer(serverId, detail)
        selected = store.findByServerId(serverId)?.let { detail.withLocal(it) } ?: detail
        refresh()
      } catch (e: Exception) {
        if (!handleGone(e)) error = friendly(e)
      } finally {
        watchingIds.remove(serverId)
        busy = false
      }
    }
  }

  /**
   * Analiza una nota desde la tarjeta: si es local la sube una sola vez, y
   * después transcribe y resume en el servidor. El audio local no se borra.
   */
  fun analyze(rec: RecordingDto) {
    if (busy) return
    viewModelScope.launch {
      busy = true
      error = null
      // Lista fresca al arrancar: una nota creada en otro dispositivo (web)
      // tiene que aparecer aunque el análisis dure horas (el refresh sólo
      // también corre al volver a la app, pero un análisis largo deja la
      // lista vieja todo el tiempo).
      refresh()
      var local = rec.localId?.let { store.get(it) }
        ?: rec.serverId?.let { store.findByServerId(it) }
      var serverId = rec.serverId ?: local?.serverId
      try {
        var current = rec

        if (serverId == null) {
          val l = local ?: throw IllegalStateException("No hay una copia local de esta nota")
          val file = l.audioFile?.let { File(it) }?.takeIf { it.exists() }
            ?: throw IllegalStateException("El audio local ya no está disponible")
          val part = MultipartBody.Part.createFormData(
            "audio", file.name, file.asRequestBody(mimeForExt(file.name).toMediaType())
          )
          val titleBody = l.title.toRequestBody("text/plain".toMediaType())
          val created = withContext(Dispatchers.IO) { api.upload(part, titleBody, durationPartOf(file)) }
          serverId = created.id ?: throw IllegalStateException("El servidor no devolvió un id")
          store.setServerId(l.localId, serverId)
          current = created
        } else {
          // El estado de referencia es el del SERVIDOR: la copia local puede
          // traer transcripción/resumen que el servidor no conoce (p. ej.
          // esta nota se re-subió tras el vaciado de la DB).
          current = withContext(Dispatchers.IO) { api.get(serverId) }
        }

        // B: mientras corre este análisis, un refresh (ON_RESUME) no debe
        // abrir un seguimiento paralelo para la misma nota.
        serverId?.let { watchingIds.add(it) }

        if (current.transcript.isNullOrEmpty()) {
          if (current.audioPath == null) {
            val l = local ?: store.findByServerId(serverId)
            val file = l?.audioFile?.let { File(it) }?.takeIf { it.exists() }
            if (file != null) {
              val part = MultipartBody.Part.createFormData(
                "audio", file.name, file.asRequestBody("audio/mp4".toMediaType())
              )
              withContext(Dispatchers.IO) { api.uploadAudio(serverId, part, durationPartOf(file)) }
            } else {
              throw IllegalStateException("No hay audio disponible para transcribir")
            }
          }
          // 202: encolar en el servidor (obligatorio — sin este POST no hay
          // job) y esperar los segmentos con polling.
          withContext(Dispatchers.IO) { api.transcribe(serverId) }
          awaitTranscribe(serverId)
          current = withContext(Dispatchers.IO) { api.get(serverId) }
          store.updateFromServer(serverId, current)
          selected = current
        }

        if (current.summary.isNullOrBlank()) {
          val started = withContext(Dispatchers.IO) { api.summarize(serverId, SummarizeReq()) }
          if (started.status == "summarizing") {
            selected = current.copy(status = "summarizing")
            list = list.map { if (it.serverId == serverId) it.copy(status = "summarizing", error = null) else it }
          }
          current = if (started.status == "summarizing" || started.summary.isNullOrBlank()) {
            awaitSummary(serverId)
          } else {
            started
          }
          store.updateFromServer(serverId, current)
        }

        local = store.findByServerId(serverId)
        selected = if (local != null) current.withLocal(local) else current
        refresh()
      } catch (e: Exception) {
        if (!handleGone(e)) {
          val msg = friendly(e)
          val l = local
          if (l != null && shouldPersistAnalyzeError(serverId)) {
            // La card se limpia sola en el próximo sync (updateFromServer).
            store.setStatus(l.localId, "error", msg)
          } else {
            // Sin serverId nadie limpia la card: solo banner transitorio
            // (además evita duplicar el mismo mensaje en banner + card).
            error = msg
          }
          refresh()
        }
      } finally {
        serverId?.let { watchingIds.remove(it) }
        busy = false
      }
    }
  }

  fun ask(question: String) {
    val rec = selected ?: return
    val serverId = rec.serverId
    if (serverId == null) {
      error = "Analizá la nota primero para poder preguntarle a ApIA."
      return
    }
    if (question.isBlank()) return
    viewModelScope.launch {
      busy = true
      error = null
      try {
        val res = withContext(Dispatchers.IO) { api.ask(serverId, AskReq(question.trim())) }
        answer = res.answer.orEmpty().ifBlank { "Sin respuesta." }
      } catch (e: Exception) {
        if (!handleGone(e)) error = friendly(e)
      } finally {
        busy = false
      }
    }
  }

  fun requestDelete(rec: RecordingDto) {
    pendingDelete = rec
  }

  fun cancelDelete() {
    pendingDelete = null
  }

  fun confirmDelete() {
    val rec = pendingDelete ?: return
    pendingDelete = null
    viewModelScope.launch {
      busy = true
      error = null
      try {
        val serverId = rec.serverId
        if (serverId != null) {
          try {
            val res = withContext(Dispatchers.IO) { api.delete(serverId) }
            if (!res.isSuccessful && res.code() != 404) throw HttpException(res)
          } catch (e: HttpException) {
            if (e.code() != 404) throw e
          }
        }
        rec.localId?.let { withContext(Dispatchers.IO) { store.delete(it) } }
          ?: rec.serverId?.let { withContext(Dispatchers.IO) { store.deleteByServerId(it) } }
        if (selected?.id == rec.id) close()
        refresh()
      } catch (e: Exception) {
        error = friendly(e)
      } finally {
        busy = false
      }
    }
  }

  fun requestReleaseAudio(rec: RecordingDto) {
    pendingRelease = rec
  }

  fun cancelReleaseAudio() {
    pendingRelease = null
  }

  fun confirmReleaseAudio() {
    val rec = pendingRelease ?: return
    pendingRelease = null
    viewModelScope.launch {
      busy = true
      error = null
      try {
        val localId = rec.localId
        if (localId != null) {
          withContext(Dispatchers.IO) {
            store.get(localId)?.audioFile?.let { path ->
              try {
                File(path).delete()
              } catch (_: Exception) {
              }
            }
            store.setAudioFile(localId, null)
          }
        }
        if (selected?.id == rec.id) selected = selected?.copy(hasLocalAudio = false)
        refresh()
      } catch (e: Exception) {
        error = friendly(e)
      } finally {
        busy = false
      }
    }
  }

  fun localAudioPath(rec: RecordingDto): File? {
    val localId = rec.localId ?: return null
    val path = store.get(localId)?.audioFile ?: return null
    return File(path).takeIf { it.exists() }
  }

  fun serverAudioUrl(rec: RecordingDto): String? {
    val name = rec.audioPath
      ?.substringAfterLast('/')
      ?.substringAfterLast('\\')
      ?.takeIf { it.isNotBlank() }
      ?: return null
    // El reproductor no manda Authorization: el token viaja como query param.
    val base = Net.normalize(serverUrl) + "files/" + name
    return if (accessToken.isNotEmpty()) "$base?token=$accessToken" else base
  }

  private suspend fun awaitSummary(serverId: String): RecordingDto = withContext(Dispatchers.IO) {
    val deadline = System.currentTimeMillis() + 12 * 60_000
    var lastNetworkError: IOException? = null
    while (System.currentTimeMillis() < deadline) {
      delay(2500)
      val d = try {
        api.get(serverId)
      } catch (io: IOException) {
        // Un blip de red no aborta el polling: reintenta hasta el deadline
        // en vez de tirar abajo todo el análisis.
        lastNetworkError = io
        continue
      }
      lastNetworkError = null
      if (d.status == "error") throw IllegalStateException(d.error ?: "No se pudo resumir")
      // Estado terminal: devuelve aunque el resumen VIEJO ya estuviera presente.
      // Antes se volvía apenas summary no estuviera vacío, así que con una nota
      // que ya tenía resumen el primer poll salía con el estado recién puesto en
      // "summarizing" y el banner quedaba pegado para siempre.
      if (!isServerProcessing(d.status)) return@withContext d
    }
    throw lastNetworkError
      ?: IllegalStateException("El resumen está tardando demasiado. Probá de nuevo en unos minutos.")
  }

  /**
   * La transcripción corre en la cola del backend (202): esperamos a que
   * tenga segmentos. Timeout 90 min — 2 h de audio en la VM pueden tardar.
   */
  private suspend fun awaitTranscribe(serverId: String): RecordingDto = withContext(Dispatchers.IO) {
    val deadline = System.currentTimeMillis() + 90 * 60_000
    var lastNetworkError: IOException? = null
    while (System.currentTimeMillis() < deadline) {
      delay(3000)
      val d = try {
        api.get(serverId)
      } catch (io: IOException) {
        // Un blip de red no aborta 90 min de polling: reintenta hasta el deadline.
        lastNetworkError = io
        continue
      }
      lastNetworkError = null
      if (d.status == "error") throw IllegalStateException(d.error ?: "No se pudo transcribir")
      if (!d.transcript.isNullOrEmpty()) return@withContext d
    }
    throw lastNetworkError
      ?: IllegalStateException("La transcripción está tardando demasiado. Revisá la nota más tarde.")
  }

  private fun handleGone(e: Exception): Boolean {
    if (e is HttpException && e.code() == 404) {
      close()
      error = "Esa nota ya no existe en el servidor. La copia local sigue disponible."
      refresh()
      return true
    }
    return false
  }

}

/**
 * Mensaje `error` del cuerpo JSON del server. Cubre el 429 de cuota de
 * audio diaria (S1) y el de rate limit (S7): sin esto el usuario solo ve
 * "HTTP 429 Client Error" y no entiende qué pasó.
 */
private fun serverErrorMessage(e: HttpException): String? = try {
  val raw = e.response()?.errorBody()?.string()
  if (raw.isNullOrBlank()) null
  else JsonParser.parseString(raw).asJsonObject
    .get("error")?.takeIf { it.isJsonPrimitive }?.asString
} catch (parse: Exception) {
  null
}

fun friendly(e: Exception): String =
  if (e is HttpException && e.code() == 401)
    "Sesión expirada. Volvé a iniciar sesión."
  else if (e is HttpException && e.code() == 429)
    serverErrorMessage(e) ?: "Demasiadas solicitudes. Esperá un momento y volvé a intentarlo."
  // Fallos de red: el sistema tira mensajes crudos en inglés
  // ("Unable to resolve host ...") que el usuario no entiende.
  else if (e is java.net.UnknownHostException)
    "Sin conexión a internet. Revisá tu red y volvé a intentarlo."
  else if (e is java.net.SocketTimeoutException)
    "El servidor tardó en responder. Volvé a intentarlo en unos minutos."
  else if (e is java.io.IOException)
    "No se pudo conectar con el servidor. Revisá tu conexión y volvé a intentarlo."
  else e.message?.takeIf { it.isNotBlank() } ?: e.javaClass.simpleName

/**
 * El error de `analyze` se persiste en la card SOLO si la nota ya existe en
 * el servidor (tiene serverId): así `updateFromServer` puede limpiarlo en el
 * próximo sync. Sin serverId el fallo es previo a la subida y quedaría
 * pegado para siempre (nadie lo limpia), así que va solo al banner.
 */
fun shouldPersistAnalyzeError(serverId: String?): Boolean = serverId != null

/**
 * Merge de la lista del teléfono con la del servidor, ordenado por fecha
 * descendente. Sin el orden, las notas que sólo viven en el servidor (creadas
 * en la web) quedaban DESPUÉS de todas las locales — la más nueva (una
 * importada hace minutos) aparecía al final de la lista y "no se veía".
 */
internal fun merge(locals: List<LocalNote>, server: List<RecordingDto>): List<RecordingDto> {
  val byServer = server.filter { it.id != null }.associateBy { it.id!! }
  val used = mutableSetOf<String>()
  val out = mutableListOf<RecordingDto>()

  for (local in locals) {
    val remote = local.serverId?.let { byServer[it] }
    if (remote != null) {
      used.add(remote.id!!)
      out.add(remote.withLocal(local))
    } else {
      out.add(local.toDto(null))
    }
  }
  for (remote in server) {
    if (remote.id != null && !used.contains(remote.id)) out.add(remote)
  }
  return out.sortedByDescending { createdAtMillis(it.createdAt) }
}

/**
 * Clave de orden para `createdAt`: el backend manda ISO8601 y las notas
 * locales armadas por [toDto] dejan el epoch en string — ambos formatos
 * conviven en la misma lista.
 */
private fun createdAtMillis(raw: String?): Long {
  if (raw.isNullOrEmpty()) return 0L
  raw.toLongOrNull()?.let { return it }
  return runCatching { java.time.Instant.parse(raw).toEpochMilli() }.getOrDefault(0L)
}

private fun LocalNote.toDto(remote: RecordingDto?): RecordingDto = RecordingDto(
  id = remote?.id ?: localId,
  title = remote?.title?.takeIf { it.isNotBlank() } ?: title,
  status = remote?.status ?: status,
  error = remote?.error ?: error,
  audioPath = remote?.audioPath,
  summary = remote?.summary ?: summary,
  mindmap = remote?.mindmap ?: mindmap,
  transcript = remote?.transcript?.takeIf { it.isNotEmpty() } ?: transcript,
  localId = localId,
  serverId = remote?.id ?: serverId,
  hasLocalAudio = audioFile?.let { File(it).exists() } == true,
  createdAt = remote?.createdAt ?: createdAt.toString(),
)

private fun RecordingDto.withLocal(local: LocalNote): RecordingDto = copy(
  localId = local.localId,
  serverId = id,
  hasLocalAudio = local.audioFile?.let { File(it).exists() } == true,
  title = title?.takeIf { it.isNotBlank() } ?: local.title,
  status = status ?: local.status,
  error = if (!summary.isNullOrBlank()) null else (error ?: local.error),
  summary = summary ?: local.summary,
  mindmap = mindmap ?: local.mindmap,
  transcript = transcript?.takeIf { it.isNotEmpty() } ?: local.transcript,
  createdAt = createdAt ?: local.createdAt.toString(),
)

