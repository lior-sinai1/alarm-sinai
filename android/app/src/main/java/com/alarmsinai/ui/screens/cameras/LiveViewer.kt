package com.alarmsinai.ui.screens.cameras

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.HighQuality
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.RotateRight
import androidx.compose.material.icons.filled.Sd
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.media3.exoplayer.ExoPlayer
import com.alarmsinai.data.CameraRepository
import com.alarmsinai.data.model.CameraEvent
import com.alarmsinai.data.model.CameraInfo
import com.alarmsinai.ui.theme.AlarmOrange
import com.alarmsinai.viewmodel.CamerasViewModel
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor

// ─── Full screen view: live + playback with a timeline (like the desktop app) ─────
// Live by default. The timeline at the bottom shows which stretches have footage; drag
// the red line (or tap) to play from there. Playback loads the recording in 5-minute
// chunks via /cameras/:id/export, each inside one continuous block, so video time maps
// straight to clock time.

private const val CHUNK_SEC = 300L
private val SPANS = listOf(3600.0 to "שעה", 6 * 3600.0 to "6 שעות", 24 * 3600.0 to "24 שעות")
private val RATES = listOf(0.5f, 1f, 2f, 4f, 8f)
private val TL_BLOCK = Color(0xFF2E7D32)
private val TL_EVENT = Color(0xFFFFA000)
private val TL_HEAD = Color(0xFFE53935)

private fun nowSec() = System.currentTimeMillis() / 1000.0
private fun fmt(pattern: String, t: Double) = SimpleDateFormat(pattern, Locale("he")).format(Date((t * 1000).toLong()))

private data class Chunk(val start: Long, val end: Long, val url: String)

@Composable
internal fun LiveDialog(vm: CamerasViewModel, cam: CameraInfo, onClose: () -> Unit) {
    val route by vm.route.collectAsState()
    val scope = rememberCoroutineScope()
    // Away from home use the light sub-stream by default (data usage).
    var hq by remember { mutableStateOf(route == CameraRepository.Route.LAN) }
    var liveUrl by remember { mutableStateOf<String?>(null) }
    var liveFailed by remember { mutableStateOf(false) }
    var liveError by remember { mutableStateOf<String?>(null) }
    var liveTry by remember { mutableIntStateOf(0) }
    var autoRetries by remember { mutableIntStateOf(0) }
    var rotation by remember(cam.id) { mutableIntStateOf(cam.rotation) }
    var tilt by remember(cam.id) { mutableDoubleStateOf(cam.tilt) }
    var showRotate by remember { mutableStateOf(false) }
    var showBar by remember { mutableStateOf(true) }
    val zoom = rememberZoomState(cam.id)

    // Timeline / playback state
    var chunk by remember { mutableStateOf<Chunk?>(null) }       // null = live
    var player by remember { mutableStateOf<ExoPlayer?>(null) }
    var pos by remember { mutableDoubleStateOf(nowSec()) }
    var span by remember { mutableDoubleStateOf(24 * 3600.0) }
    var to by remember { mutableDoubleStateOf(nowSec()) }
    var follow by remember { mutableStateOf(true) }
    var blocks by remember { mutableStateOf<List<Pair<Double, Double>>>(emptyList()) }
    var events by remember { mutableStateOf<List<CameraEvent>>(emptyList()) }
    var rate by remember { mutableFloatStateOf(1f) }
    var paused by remember { mutableStateOf(false) }
    var scrubT by remember { mutableStateOf<Double?>(null) }
    var preview by remember { mutableStateOf<ImageBitmap?>(null) }
    var status by remember { mutableStateOf<String?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    val live = chunk == null

    LaunchedEffect(hq, liveTry) {
        liveFailed = false
        // A fresh query each try so the player really reconnects.
        liveUrl = vm.repo.liveUrl(cam.id, sub = !hq).let { it + (if ('?' in it) "&" else "?") + "try=$liveTry" }
    }

    fun blockAt(t: Double) = blocks.firstOrNull { t >= it.first && t < it.second }

    fun goLive() {
        chunk = null; player = null; preview = null; paused = false
        follow = true; to = nowSec(); pos = nowSec(); status = null
    }

    fun seekTo(target: Double, dir: Int = 1) {
        var t = minOf(target, nowSec() - 5)
        var blk = blockAt(t)
        if (blk == null) {
            // Not recorded here: jump to the nearest footage in the direction of travel.
            val next = blocks.firstOrNull { it.first > t }
            val prev = blocks.lastOrNull { it.second <= t }
            when {
                dir < 0 && prev != null -> { blk = prev; t = maxOf(prev.first, prev.second - 30) }
                next != null -> { blk = next; t = next.first }
                prev != null -> { blk = prev; t = maxOf(prev.first, prev.second - 30) }
                else -> { status = "אין הקלטות בטווח הזה"; preview = null; return }
            }
        }
        val b = blk!!
        pos = t
        status = null
        paused = false
        val c = chunk
        val p = player
        if (c != null && p != null && t >= c.start && t < c.end - 0.5) {
            p.seekTo(((t - c.start) * 1000).toLong()); p.play()
            return
        }
        val start = floor(t).toLong()
        val end = minOf(ceil(b.second).toLong(), start + CHUNK_SEC)
        if (end - start < 2) { seekTo(b.second + 1, 1); return }
        if (!follow && (t < to - span || t > to)) to = minOf(nowSec(), t + span / 2)
        scope.launch {
            val url = vm.repo.exportUrl(cam.id, start, end)
            player = null
            chunk = Chunk(start, end, url)
        }
    }

    fun onChunkEnded() {
        val c = chunk ?: return
        val nextT = c.end + 0.5
        if (nextT >= nowSec() - 15 && blocks.none { it.first > nextT }) goLive() else seekTo(nextT, 1)
    }

    fun togglePlay() {
        val p = player
        when {
            live -> seekTo(nowSec() - 60, -1)
            p == null -> {}
            p.playbackState == androidx.media3.common.Player.STATE_ENDED -> onChunkEnded()
            p.playWhenReady -> { p.pause(); paused = true }
            else -> { p.play(); paused = false }
        }
    }

    // Clock: the red line follows the video (or "now" while live).
    LaunchedEffect(Unit) {
        while (true) {
            val c = chunk
            val p = player
            if (c == null) pos = nowSec()
            else if (p != null && scrubT == null && p.playbackState != androidx.media3.common.Player.STATE_IDLE)
                pos = c.start + p.currentPosition / 1000.0
            if (follow) to = nowSec()
            delay(250)
        }
    }

    // Footage blocks + detections of the visible range (again every minute).
    LaunchedEffect(span, reload) {
        while (true) {
            val a = (to - span).toLong()
            val b = ceil(to).toLong() + 1
            try {
                val rec = vm.repo.recordings(cam.id, a, b)
                val got = rec.blocks.filter { it.size >= 2 }.map { it[0] to it[1] }
                // Merge with what we have so panning doesn't lose earlier blocks.
                blocks = (blocks.filter { it.second < a || it.first > b } + got).sortedBy { it.first }
                events = try { vm.repo.eventsBetween(cam.id, a.toDouble(), b.toDouble()).events } catch (_: Exception) { events }
            } catch (e: retrofit2.HttpException) {
                status = if (e.code() == 404) "השרת לא מעודכן — אין ציר הקלטות" else CameraRepository.errorText(e)
            } catch (e: Exception) {
                status = "ציר ההקלטות: " + CameraRepository.errorText(e)
            }
            delay(60_000)
        }
    }

    // Preview frame while dragging the red line (latest position only).
    LaunchedEffect(Unit) {
        snapshotFlow { scrubT }.collectLatest { t ->
            if (t == null) return@collectLatest
            val c = chunk
            val p = player
            if (c != null && p != null && t >= c.start && t < c.end) {
                preview = null
                p.seekTo(((t - c.start) * 1000).toLong())
                return@collectLatest
            }
            if (blockAt(t) == null) return@collectLatest
            delay(120)
            try {
                val bytes = vm.repo.bytes(vm.repo.frameUrl(cam.id, t, 480))
                val bmp = withContext(Dispatchers.Default) {
                    android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                }
                if (bmp != null) preview = bmp.asImageBitmap()
            } catch (_: Exception) {}
        }
    }

    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Box(Modifier.fillMaxSize().background(Color.Black)) {
            val toggleBar = { showBar = !showBar }
            val c = chunk
            val u = liveUrl
            when {
                c != null -> ZoomableVideo(
                    repo = vm.repo, url = c.url, live = false, rotation = rotation, tilt = tilt,
                    modifier = Modifier.fillMaxSize(), zoomState = zoom, speed = rate, onTap = toggleBar,
                    onPlayer = { p ->
                        player = p
                        val off = ((pos - c.start) * 1000).toLong()
                        if (off > 500) p.seekTo(off)
                    },
                    onFirstFrame = { if (scrubT == null) preview = null },
                    onEnded = { onChunkEnded() },
                    onError = { status = "לא ניתן לנגן את ההקלטה בנקודה הזו"; preview = null }
                )
                liveFailed -> SnapshotFallback(vm, cam, rotation, tilt, zoom, toggleBar, liveError,
                    onRetry = { autoRetries = 0; liveTry++ })
                u != null -> ZoomableVideo(
                    repo = vm.repo, url = u, live = true, rotation = rotation, tilt = tilt,
                    modifier = Modifier.fillMaxSize(), zoomState = zoom, onTap = toggleBar,
                    onError = { err ->
                        liveError = err
                        // The stream sometimes isn't ready on the first request: retry twice by itself.
                        if (autoRetries < 2) { autoRetries++; scope.launch { delay(1500); liveTry++ } }
                        else liveFailed = true
                    }
                )
            }
            preview?.let { bmp ->
                ZoomBox(zoom, Modifier.fillMaxSize().background(Color.Black), onTap = toggleBar) {
                    RotatedImage(bmp, rotation, tilt, Modifier.fillMaxSize())
                }
            }

            if (showBar) Row(
                Modifier.fillMaxWidth().background(Color(0x66000000)).padding(4.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                IconButton(onClick = onClose) { Icon(Icons.Default.Close, "סגור", tint = Color.White) }
                Text(cam.name, color = Color.White, modifier = Modifier.weight(1f))
                if (live) IconButton(onClick = { hq = !hq }) {
                    Icon(if (hq) Icons.Default.HighQuality else Icons.Default.Sd, "איכות", tint = Color.White)
                }
                IconButton(onClick = { showRotate = !showRotate }) {
                    Icon(Icons.Default.RotateRight, "סיבוב", tint = Color.White)
                }
            }

            Column(Modifier.align(Alignment.BottomCenter).fillMaxWidth()) {
                if (route == CameraRepository.Route.NGROK && showBar) Text(
                    "צפייה דרך ngrok צורכת מהמכסה החודשית",
                    color = AlarmOrange, fontSize = 11.sp,
                    modifier = Modifier.align(Alignment.CenterHorizontally).padding(4.dp)
                )
                if (showRotate) RotatePanel(
                    rotation = rotation, tilt = tilt,
                    onRotate = { rotation = it }, onTilt = { tilt = it },
                    onSave = { r, t -> vm.saveView(cam, r, t); showRotate = false }
                )
                if (showBar) CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
                    BottomBar(
                        live = live, pos = scrubT ?: pos, paused = paused, rate = rate, status = status,
                        from = to - span, to = to, span = span, blocks = blocks, events = events,
                        onStep = { s -> seekTo((if (live) nowSec() else pos) + s, if (s < 0) -1 else 1) },
                        onPlayPause = { togglePlay() },
                        onLive = { goLive() },
                        onRate = { rate = it },
                        onSpan = { s -> span = s; to = if (live || follow) nowSec() else minOf(nowSec(), pos + s / 2) },
                        onPan = { dir -> follow = false; to = minOf(nowSec(), to + dir * span / 2); reload++ },
                        onScrub = { t ->
                            if (scrubT == null) { player?.pause() }
                            follow = false
                            scrubT = minOf(t, nowSec())
                        },
                        onRelease = { t ->
                            scrubT = null
                            val tt = minOf(t, nowSec())
                            when {
                                tt >= nowSec() - 15 -> goLive()
                                blockAt(tt) == null -> { preview = null; seekTo(tt, -1) }
                                else -> seekTo(tt, -1)   // the preview frame stays up until the video plays
                            }
                        }
                    )
                }
            }
        }
    }
}

@Composable
private fun BottomBar(
    live: Boolean, pos: Double, paused: Boolean, rate: Float, status: String?,
    from: Double, to: Double, span: Double,
    blocks: List<Pair<Double, Double>>, events: List<CameraEvent>,
    onStep: (Int) -> Unit, onPlayPause: () -> Unit, onLive: () -> Unit, onRate: (Float) -> Unit,
    onSpan: (Double) -> Unit, onPan: (Int) -> Unit,
    onScrub: (Double) -> Unit, onRelease: (Double) -> Unit
) {
    Column(Modifier.fillMaxWidth().background(Color(0xCC000000)).padding(horizontal = 6.dp, vertical = 4.dp)) {
        // Time + live
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (live) "● שידור חי" else fmt("dd/MM/yy HH:mm:ss", pos),
                color = if (live) TL_HEAD else Color.White, fontWeight = FontWeight.Bold, fontSize = 14.sp,
                modifier = Modifier.weight(1f)
            )
            status?.let { Text(it, color = AlarmOrange, fontSize = 11.sp, maxLines = 1, modifier = Modifier.padding(horizontal = 6.dp)) }
            BarButton("● חי", on = live, onClick = onLive)
        }
        // Steps + play
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly, verticalAlignment = Alignment.CenterVertically) {
            BarButton("-1ד׳") { onStep(-60) }
            BarButton("-10ש׳") { onStep(-10) }
            IconButton(onClick = onPlayPause) {
                Icon(
                    if (!live && !paused) Icons.Default.Pause else Icons.Default.PlayArrow,
                    "הפעלה / השהיה", tint = Color.White, modifier = Modifier.size(32.dp)
                )
            }
            BarButton("+10ש׳") { onStep(10) }
            BarButton("+1ד׳") { onStep(60) }
        }
        // Speed + timeline span
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Text("מהירות", color = Color.Gray, fontSize = 11.sp)
            RATES.forEach { r -> BarButton(if (r == 0.5f) "½x" else "${r.toInt()}x", on = rate == r) { onRate(r) } }
            Spacer(Modifier.width(10.dp))
            SPANS.forEach { (s, label) -> BarButton(label, on = span == s) { onSpan(s) } }
        }
        // Timeline: ‹ strip ›
        Row(verticalAlignment = Alignment.CenterVertically) {
            BarButton("‹") { onPan(-1) }
            Timeline(
                from = from, to = to, pos = pos, blocks = blocks, events = events,
                onScrub = onScrub, onRelease = onRelease,
                modifier = Modifier.weight(1f).height(58.dp)
            )
            BarButton("›") { onPan(1) }
        }
    }
}

@Composable
private fun BarButton(text: String, on: Boolean = false, onClick: () -> Unit) {
    Text(
        text, color = if (on) Color.Black else Color.White, fontSize = 13.sp, maxLines = 1, softWrap = false,
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(if (on) Color.White else Color(0x33FFFFFF))
            .clickable(onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 6.dp)
    )
}

/** Left = older, right = newer. Green = footage, orange = detections, red = position. */
@Composable
private fun Timeline(
    from: Double, to: Double, pos: Double,
    blocks: List<Pair<Double, Double>>, events: List<CameraEvent>,
    onScrub: (Double) -> Unit, onRelease: (Double) -> Unit,
    modifier: Modifier = Modifier
) {
    val measurer = rememberTextMeasurer()
    val span = (to - from).coerceAtLeast(1.0)
    val fromNow by rememberUpdatedState(from)
    val spanNow by rememberUpdatedState(span)
    val eventsNow by rememberUpdatedState(events)
    val scrub by rememberUpdatedState(onScrub)
    val release by rememberUpdatedState(onRelease)
    Canvas(
        modifier.padding(horizontal = 4.dp).pointerInput(Unit) {
            fun tOf(x: Float) = fromNow + (x / size.width).coerceIn(0f, 1f) * spanNow
            awaitEachGesture {
                val down = awaitFirstDown()
                down.consume()
                // Tap on a detection mark → a few seconds before it.
                val hit = eventsNow.minByOrNull { abs(((it.startTime - fromNow) / spanNow * size.width).toFloat() - down.position.x) }
                    ?.takeIf { abs(((it.startTime - fromNow) / spanNow * size.width).toFloat() - down.position.x) < 12.dp.toPx() }
                var x = down.position.x
                var moved = false
                scrub(tOf(x))
                while (true) {
                    val ev = awaitPointerEvent()
                    val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                    if (abs(ch.position.x - down.position.x) > viewConfiguration.touchSlop) moved = true
                    x = ch.position.x
                    ch.consume()
                    if (!ch.pressed) break
                    scrub(tOf(x))
                }
                if (!moved && hit != null) release(hit.startTime - 3) else release(tOf(x))
            }
        }
    ) {
        val w = size.width
        val barTop = 6.dp.toPx()
        val barH = 26.dp.toPx()
        fun xOf(t: Double) = ((t - from) / span * w).toFloat()
        drawRoundRect(Color(0x33FFFFFF), Offset(0f, barTop), Size(w, barH), CornerRadius(4.dp.toPx()))
        blocks.forEach { (s, e) ->
            if (e > from && s < to) {
                val l = xOf(s).coerceAtLeast(0f)
                val r = xOf(e).coerceAtMost(w)
                drawRect(TL_BLOCK, Offset(l, barTop), Size((r - l).coerceAtLeast(1.5f), barH))
            }
        }
        events.forEach { e ->
            if (e.startTime > from && e.startTime < to) {
                val x = xOf(e.startTime)
                drawRect(TL_EVENT, Offset(x - 1.5f, barTop), Size(3f, barH))
            }
        }
        // Tick labels: about 5 whatever the span.
        val steps = longArrayOf(60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600)
        val step = steps.firstOrNull { span / it <= 5 } ?: 21600
        val style = TextStyle(color = Color.LightGray, fontSize = 10.sp)
        val tz = Calendar.getInstance().let { (it.get(Calendar.ZONE_OFFSET) + it.get(Calendar.DST_OFFSET)) / 1000 }
        var t = (ceil((from + tz) / step) * step) - tz
        while (t <= to) {
            val x = xOf(t)
            val label = if (fmt("HH:mm", t) == "00:00") fmt("dd/MM", t) else fmt("HH:mm", t)
            val m = measurer.measure(label, style)
            drawLine(Color.Gray, Offset(x, barTop + barH), Offset(x, barTop + barH + 3.dp.toPx()))
            val lx = (x - m.size.width / 2f).coerceIn(0f, w - m.size.width)
            drawText(m, topLeft = Offset(lx, barTop + barH + 4.dp.toPx()))
            t += step
        }
        // Red line
        if (pos >= from && pos <= to) {
            val x = xOf(pos)
            drawLine(TL_HEAD, Offset(x, 0f), Offset(x, barTop + barH + 2.dp.toPx()), strokeWidth = 3.dp.toPx())
            drawCircle(TL_HEAD, 5.dp.toPx(), Offset(x, barTop / 2 + 1f))
        }
    }
}

@Composable
private fun SnapshotFallback(
    vm: CamerasViewModel, cam: CameraInfo, rotation: Int, tilt: Double, zoom: ZoomState, onTap: () -> Unit,
    error: String?, onRetry: () -> Unit
) {
    val (bmp, _) = rememberAuthBitmap(vm.repo, "fs-" + cam.id, refreshMs = 1_000) { vm.repo.snapshotUrl(cam.id, 720) }
    Box(Modifier.fillMaxSize()) {
        ZoomBox(zoom, Modifier.fillMaxSize(), onTap = onTap) {
            if (bmp != null) RotatedImage(bmp, rotation, tilt, Modifier.fillMaxSize())
        }
        Column(
            Modifier.align(Alignment.TopCenter).padding(top = 60.dp).background(Color(0x99000000)).padding(6.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Text("וידאו לא זמין — מוצגת תמונה מתחלפת", color = Color.White, fontSize = 12.sp)
            if (error != null) Text(error, color = Color.LightGray, fontSize = 10.sp)
            TextButton(onClick = onRetry) { Text("נסה וידאו שוב", color = Color.White) }
        }
    }
}
