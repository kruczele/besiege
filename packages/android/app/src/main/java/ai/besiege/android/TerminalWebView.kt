package ai.besiege.android

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.webkit.WebViewAssetLoader
import kotlinx.serialization.json.JsonPrimitive

private const val MAX_CRASHES = 3
private const val PAGE = "https://${WebViewAssetLoader.DEFAULT_DOMAIN}/assets/terminal/index.html"

/**
 * Draws a terminal with the bundled xterm.js. The page only draws and reports
 * input: it has no network access and never sees the token.
 */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor")
class TerminalWebView(
    context: Context,
    private val onInput: (String) -> Unit,
    private val onResize: (cols: Int, rows: Int) -> Unit,
    private val onLost: () -> Unit,
) : FrameLayout(context) {
    private var web = createPage()
    var ready by mutableStateOf(false)
        private set
    private var crashes = 0
    private val pending = mutableListOf<String>()

    var failed by mutableStateOf(false)
        private set

    private fun createPage(): WebView {
        val web = WebView(context)
        val assets = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
            .build()
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
                assets.shouldInterceptRequest(request.url) ?: WebResourceResponse(null, null, null)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

            // Android reclaims renderers of apps in the background. Left
            // unhandled, that kills the whole app.
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                destroy()
                ready = false
                pending.clear()
                if (detail.didCrash() && ++crashes >= MAX_CRASHES) {
                    failed = true
                } else {
                    this@TerminalWebView.web = createPage()
                    onLost()
                }
                return true
            }
        }
        web.settings.javaScriptEnabled = true
        web.setBackgroundColor(context.getColor(R.color.charcoal))
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web.addJavascriptInterface(Bridge(web), "besiege")
        web.loadUrl(PAGE)
        addView(web, LayoutParams(MATCH_PARENT, MATCH_PARENT))
        return web
    }

    fun write(data: String, fresh: Boolean) = call("write", JsonPrimitive(data), JsonPrimitive(fresh))

    /** As a paste, so a multi-line prompt isn't submitted line by line. */
    fun paste(text: String) = call("paste", JsonPrimitive(text))

    fun arrow(direction: Char) = call("arrow", JsonPrimitive(direction.toString()))

    fun destroy() {
        removeView(web)
        web.destroy()
    }

    private fun call(function: String, vararg args: JsonPrimitive) {
        val script = "terminal.$function(${args.joinToString(",")})"
        if (ready) web.evaluateJavascript(script, null) else pending += script
    }

    // Called on a WebView thread.
    private inner class Bridge(private val page: WebView) {
        @JavascriptInterface
        fun ready() {
            fromPage {
                ready = true
                for (script in pending) web.evaluateJavascript(script, null)
                pending.clear()
            }
        }

        @JavascriptInterface
        fun input(data: String) {
            fromPage { onInput(data) }
        }

        @JavascriptInterface
        fun resize(cols: Int, rows: Int) {
            fromPage { onResize(cols, rows) }
        }

        @JavascriptInterface
        fun openLink(url: String) {
            fromPage {
                val uri = Uri.parse(url)
                if (uri.scheme != "http" && uri.scheme != "https") return@fromPage
                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, uri)) }
            }
        }

        @JavascriptInterface
        fun copyLink(url: String) {
            fromPage {
                val uri = Uri.parse(url)
                if (uri.scheme != "http" && uri.scheme != "https") return@fromPage
                context.getSystemService(ClipboardManager::class.java)
                    ?.setPrimaryClip(ClipData.newPlainText("link", url))
            }
        }

        private fun fromPage(block: () -> Unit) {
            post { if (page === web) block() }
        }
    }
}
