package ai.besiege.android

import android.annotation.SuppressLint
import android.content.Context
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.WebViewAssetLoader
import kotlinx.serialization.json.JsonPrimitive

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
) : FrameLayout(context) {
    private val web = WebView(context)
    private var ready = false
    private val pending = mutableListOf<String>()

    init {
        val assets = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
            .build()
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
                assets.shouldInterceptRequest(request.url) ?: WebResourceResponse(null, null, null)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
        }
        web.settings.javaScriptEnabled = true
        web.setBackgroundColor(context.getColor(R.color.charcoal))
        web.addJavascriptInterface(Bridge(), "besiege")
        web.loadUrl(PAGE)
        addView(web, LayoutParams(MATCH_PARENT, MATCH_PARENT))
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
    private inner class Bridge {
        @JavascriptInterface
        fun ready() {
            post {
                ready = true
                for (script in pending) web.evaluateJavascript(script, null)
                pending.clear()
            }
        }

        @JavascriptInterface
        fun input(data: String) {
            post { onInput(data) }
        }

        @JavascriptInterface
        fun resize(cols: Int, rows: Int) {
            post { onResize(cols, rows) }
        }
    }
}
