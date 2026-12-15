package com.alarmsinai.ui.screens.cameras

import android.graphics.BitmapFactory
import android.view.TextureView
import androidx.annotation.OptIn
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoSize
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import com.alarmsinai.data.CameraRepository
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.min
import kotlin.math.sin

/** Size of a w×h box after rotating it by [deg] degrees. */
internal fun rotatedBounds(w: Float, h: Float, deg: Float): Pair<Float, Float> {
    val r = Math.toRadians(deg.toDouble())
    val c = abs(cos(r)).toFloat()
    val s = abs(sin(r)).toFloat()
    return (w * c + h * s) to (w * s + h * c)
}

/**
 * Loads an image through the authenticated client. [url] is resolved lazily because the
 * route (home / Tailscale / ngrok) is picked at runtime. refreshMs > 0 reloads in a loop.
 */
@Composable
fun rememberAuthBitmap(
    repo: CameraRepository,
    key: Any,
    refreshMs: Long = 0,
    url: suspend () -> String
): Pair<ImageBitmap?, Boolean> {
    var bmp by remember(key) { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember(key) { mutableStateOf(false) }
    LaunchedEffect(key, refreshMs) {
        while (true) {
            try {
                val bytes = repo.bytes(url())
                val decoded = withContext(Dispatchers.Default) {
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
                }
                if (decoded != null) { bmp = decoded; failed = false } else failed = true
            } catch (_: Exception) {
                failed = true
            }
            if (refreshMs <= 0) break
            delay(if (failed) maxOf(refreshMs, 5_000) else refreshMs)
        }
    }
    return bmp to failed
}

/** Draws [bitmap] rotated by rotation + tilt, scaled to fit the box. */
@Composable
fun RotatedImage(bitmap: ImageBitmap, rotation: Int, tilt: Double, modifier: Modifier = Modifier) {
    Canvas(modifier.clipToBounds()) {
        val deg = rotation + tilt.toFloat()
        val (bw, bh) = rotatedBounds(bitmap.width.toFloat(), bitmap.height.toFloat(), deg)
        val scale = min(size.width / bw, size.height / bh)
        withTransform({
            translate(size.width / 2f, size.height / 2f)
            rotate(deg, pivot = Offset.Zero)
            scale(scale, scale, pivot = Offset.Zero)
        }) {
            drawImage(bitmap, topLeft = Offset(-bitmap.width / 2f, -bitmap.height / 2f))
        }
    }
}

/** Width / height of the image as shown after rotation (for card aspect ratios). */
fun shownAspect(w: Int, h: Int, rotation: Int): Float =
    if (rotation == 90 || rotation == 270) h.toFloat() / w else w.toFloat() / h

/**
 * Zoom of a picture: [zoom] ≥ 1 and [pan] (pixels, from the centre). [contentW]/[contentH]
 * is the picture's size on screen at zoom 1 (to stop panning past its edges).
 * One state can be shared by several views (live → playback keep the same zoom).
 */
@Stable
class ZoomState {
    var zoom by mutableFloatStateOf(1f)
    var pan by mutableStateOf(Offset.Zero)
    internal var boxW = 0f
    internal var boxH = 0f
    internal var contentW = 0f
    internal var contentH = 0f

    fun reset() { zoom = 1f; pan = Offset.Zero }

    private fun clamp(p: Offset): Offset {
        val cw = if (contentW > 0f) contentW else boxW
        val ch = if (contentH > 0f) contentH else boxH
        val maxX = (cw * zoom - boxW).coerceAtLeast(0f) / 2f
        val maxY = (ch * zoom - boxH).coerceAtLeast(0f) / 2f
        return Offset(p.x.coerceIn(-maxX, maxX), p.y.coerceIn(-maxY, maxY))
    }

    /** Zoom by [factor] keeping the point [c] (relative to the box centre) under the fingers. */
    fun zoomAt(factor: Float, c: Offset) {
        val z2 = (zoom * factor).coerceIn(1f, 8f)
        if (z2 <= 1.001f) { reset(); return }
        val p = c - (c - pan) * (z2 / zoom)
        zoom = z2
        pan = clamp(p)
    }

    fun moveBy(d: Offset) { if (zoom > 1f) pan = clamp(pan + d) }
}

@Composable
fun rememberZoomState(key: Any? = Unit) = remember(key) { ZoomState() }

/**
 * Gestures on a picture: two fingers spread = zoom in, pinch = zoom out (back to the whole
 * picture), one finger held and slid = move the zoomed picture, double tap = zoom 2.5x / back,
 * single tap = [onTap].
 */
fun Modifier.zoomGestures(state: ZoomState, onTap: (() -> Unit)? = null): Modifier = composed {
    val scope = rememberCoroutineScope()
    val tapJob = remember { arrayOfNulls<Job>(1) }
    val lastTap = remember { longArrayOf(0L) }
    val currentOnTap by rememberUpdatedState(onTap)
    pointerInput(state) {
        awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            val center = Offset(size.width / 2f, size.height / 2f)
            var multi = false
            var moved = false
            var upTime = down.uptimeMillis
            while (true) {
                val event = awaitPointerEvent()
                val pressed = event.changes.count { it.pressed }
                if (pressed == 0) { upTime = event.changes.first().uptimeMillis; break }
                if (pressed >= 2) multi = true
                if (!moved && (multi || event.changes.any {
                        (it.position - down.position).getDistance() > viewConfiguration.touchSlop })) moved = true
                if (!moved) continue
                if (multi) {
                    val c = event.calculateCentroid(useCurrent = true)
                    val zc = event.calculateZoom()
                    if (zc != 1f && c != Offset.Unspecified) state.zoomAt(zc, c - center)
                }
                if (multi || state.zoom > 1f) {
                    state.moveBy(event.calculatePan())
                    event.changes.forEach { if (it.positionChanged()) it.consume() }
                }
            }
            if (state.zoom < 1.05f) state.reset()
            if (!moved && !multi) {
                if (upTime - lastTap[0] < 300) {
                    // Double tap
                    tapJob[0]?.cancel()
                    lastTap[0] = 0L
                    if (state.zoom > 1f) state.reset()
                    else state.zoomAt(2.5f, down.position - center)
                } else {
                    lastTap[0] = upTime
                    tapJob[0]?.cancel()
                    tapJob[0] = scope.launch { delay(300); currentOnTap?.invoke() }
                }
            }
        }
    }
}

/** A box whose content is zoomed / moved by [state] (pictures that are not video). */
@Composable
fun ZoomBox(
    state: ZoomState,
    modifier: Modifier = Modifier,
    onTap: (() -> Unit)? = null,
    content: @Composable BoxScope.() -> Unit
) {
    BoxWithConstraints(modifier.clipToBounds().zoomGestures(state, onTap)) {
        state.boxW = constraints.maxWidth.toFloat()
        state.boxH = constraints.maxHeight.toFloat()
        Box(
            Modifier.fillMaxSize().graphicsLayer {
                scaleX = state.zoom; scaleY = state.zoom
                translationX = state.pan.x; translationY = state.pan.y
            },
            content = content
        )
        ZoomLabel(state)
    }
}

@Composable
private fun BoxScope.ZoomLabel(state: ZoomState) {
    if (state.zoom > 1.01f) Text(
        "×%.1f".format(state.zoom), color = Color.White, fontSize = 12.sp,
        modifier = Modifier.align(Alignment.TopEnd).padding(top = 60.dp, end = 8.dp)
            .background(Color(0x88000000)).padding(horizontal = 4.dp)
    )
}

/**
 * Video through ExoPlayer on a TextureView (so it can rotate), with pinch-zoom,
 * pan and double-tap. Works for the live fMP4 stream and for recorded clips.
 */
@OptIn(UnstableApi::class)
@Composable
fun ZoomableVideo(
    repo: CameraRepository,
    url: String,
    live: Boolean,
    rotation: Int,
    tilt: Double,
    modifier: Modifier = Modifier,
    zoomState: ZoomState = rememberZoomState(url),
    speed: Float = 1f,
    onTap: (() -> Unit)? = null,
    onPlayer: (ExoPlayer) -> Unit = {},
    onFirstFrame: () -> Unit = {},
    onEnded: () -> Unit = {},
    onError: (String) -> Unit = {}
) {
    val context = LocalContext.current
    var videoSize by remember { mutableStateOf(VideoSize.UNKNOWN) }
    var buffering by remember { mutableStateOf(true) }
    val firstFrame by rememberUpdatedState(onFirstFrame)
    val ended by rememberUpdatedState(onEnded)
    val error by rememberUpdatedState(onError)

    val player = remember(url) {
        val loadControl = if (live) DefaultLoadControl.Builder()
            .setBufferDurationsMs(1_000, 5_000, 300, 500)   // start fast, stay close to live
            .build() else DefaultLoadControl()
        ExoPlayer.Builder(context)
            .setLoadControl(loadControl)
            .setMediaSourceFactory(DefaultMediaSourceFactory(OkHttpDataSource.Factory(repo.http)))
            .build().apply {
                setMediaItem(MediaItem.fromUri(url))
                playWhenReady = true
                prepare()
            }
    }
    DisposableEffect(player) {
        val listener = object : Player.Listener {
            override fun onVideoSizeChanged(size: VideoSize) { videoSize = size }
            override fun onPlaybackStateChanged(state: Int) {
                buffering = state == Player.STATE_BUFFERING
                if (state == Player.STATE_ENDED) ended()
            }
            override fun onRenderedFirstFrame() { firstFrame() }
            override fun onPlayerError(e: PlaybackException) { error(describeError(e)) }
        }
        player.addListener(listener)
        onPlayer(player)
        onDispose { player.removeListener(listener); player.release() }
    }
    LaunchedEffect(player, speed) { if (!live) player.setPlaybackSpeed(speed) }

    BoxWithConstraints(
        modifier
            .clipToBounds()
            .background(Color.Black)
            .zoomGestures(zoomState, onTap),
        contentAlignment = Alignment.Center
    ) {
        val density = LocalDensity.current
        val boxW = constraints.maxWidth.toFloat()
        val boxH = constraints.maxHeight.toFloat()
        val vw = if (videoSize.width > 0) videoSize.width * videoSize.pixelWidthHeightRatio else 16f
        val vh = if (videoSize.height > 0) videoSize.height.toFloat() else 9f
        val deg = rotation + tilt.toFloat()
        val (bw, bh) = rotatedBounds(vw, vh, deg)
        val fit = min(boxW / bw, boxH / bh)
        zoomState.boxW = boxW; zoomState.boxH = boxH
        zoomState.contentW = bw * fit; zoomState.contentH = bh * fit
        val w = with(density) { (vw * fit).toDp() }
        val h = with(density) { (vh * fit).toDp() }

        AndroidView(
            factory = { ctx -> TextureView(ctx).also { player.setVideoTextureView(it) } },
            update = { player.setVideoTextureView(it) },
            modifier = Modifier
                .size(w, h)
                .graphicsLayer {
                    rotationZ = deg
                    scaleX = zoomState.zoom; scaleY = zoomState.zoom
                    translationX = zoomState.pan.x; translationY = zoomState.pan.y
                }
        )
        if (buffering) CircularProgressIndicator(Modifier.size(36.dp), color = Color.White)
        ZoomLabel(zoomState)
    }
}

/** Short technical reason for a player error (shown to the user, for diagnosis). */
internal fun describeError(e: PlaybackException): String {
    val http = generateSequence<Throwable>(e) { it.cause }
        .filterIsInstance<androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException>().firstOrNull()
    val root = generateSequence<Throwable>(e) { it.cause }.last()
    return buildString {
        append(e.errorCodeName.removePrefix("ERROR_CODE_"))
        if (http != null) append(" · HTTP ${http.responseCode}")
        else if (root !== e) append(" · ${root.javaClass.simpleName}: ${root.message ?: ""}".take(140))
    }
}
