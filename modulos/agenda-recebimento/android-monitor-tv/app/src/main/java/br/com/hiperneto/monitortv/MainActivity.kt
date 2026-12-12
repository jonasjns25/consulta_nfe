package br.com.hiperneto.monitortv

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import br.com.hiperneto.monitortv.databinding.ActivityMainBinding

/**
 * Abre SOMENTE /agenda-recebimento/tv.html?token=…
 * Bloqueia a home/login da Consulta NF-e.
 */
class MainActivity : AppCompatActivity() {
    private lateinit var binding: ActivityMainBinding
    private var toolbarVisible = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!Prefs.configured(this)) {
            startActivity(Intent(this, SettingsActivity::class.java))
            finish()
            return
        }

        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        esconderSistema()

        val web = binding.web
        web.setBackgroundColor(Color.parseColor("#F3F5F8"))
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            userAgentString = "$userAgentString MonitorPortaoTV/1.1.1"
        }
        web.webChromeClient = WebChromeClient()
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val url = request.url?.toString().orEmpty()
                if (Prefs.ehHomeConsultaNfe(url) || !Prefs.urlDoMonitor(this@MainActivity, url)) {
                    abrirMonitor()
                    return true
                }
                return false
            }

            @Deprecated("Deprecated in Java")
            override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean {
                if (Prefs.ehHomeConsultaNfe(url) || !Prefs.urlDoMonitor(this@MainActivity, url)) {
                    abrirMonitor()
                    return true
                }
                return false
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (Prefs.ehHomeConsultaNfe(url)) {
                    abrirMonitor()
                    return
                }
                binding.status.visibility = View.GONE
                binding.web.visibility = View.VISIBLE
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                if (!request.isForMainFrame) return
                val dest = Prefs.monitorUrl(this@MainActivity)
                binding.status.visibility = View.VISIBLE
                binding.status.text =
                    "Não abriu o monitor.\n$dest\n${error.description}\n\nNa TV use o IP do servidor (não localhost)."
                binding.web.visibility = View.INVISIBLE
                alternarToolbar(forceShow = true)
            }
        }

        binding.btnReload.setOnClickListener { abrirMonitor() }
        binding.btnSettings.setOnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }
        binding.root.setOnLongClickListener {
            alternarToolbar()
            true
        }
        web.setOnLongClickListener {
            alternarToolbar()
            true
        }

        abrirMonitor()
    }

    private fun abrirMonitor() {
        val url = Prefs.monitorUrl(this)
        binding.status.visibility = View.VISIBLE
        binding.status.text = "Abrindo monitor…\n$url"
        binding.web.visibility = View.INVISIBLE
        binding.web.loadUrl(url)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (Prefs.configured(this) && ::binding.isInitialized) abrirMonitor()
    }

    override fun onResume() {
        super.onResume()
        esconderSistema()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_MENU || keyCode == KeyEvent.KEYCODE_INFO) {
            alternarToolbar()
            return true
        }
        return super.onKeyDown(keyCode, event)
    }

    private fun alternarToolbar(forceShow: Boolean? = null) {
        toolbarVisible = forceShow ?: !toolbarVisible
        binding.toolbar.visibility = if (toolbarVisible) View.VISIBLE else View.GONE
    }

    private fun esconderSistema() {
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }
}
