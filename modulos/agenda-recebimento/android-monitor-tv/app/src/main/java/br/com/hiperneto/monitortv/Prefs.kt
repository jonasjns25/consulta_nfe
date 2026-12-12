package br.com.hiperneto.monitortv

import android.content.Context
import android.net.Uri
import java.net.URLEncoder

object Prefs {
    private const val NAME = "monitor_tv"
    private const val KEY_HOST = "host"
    private const val KEY_TOKEN = "token"
    private const val MONITOR_PATH = "/agenda-recebimento/tv.html"

    fun host(ctx: Context): String =
        ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE)
            .getString(KEY_HOST, null)
            ?.trim()
            .orEmpty()
            .ifEmpty { ctx.getString(R.string.default_host) }

    fun token(ctx: Context): String =
        ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE)
            .getString(KEY_TOKEN, "")
            ?.trim()
            .orEmpty()

    fun configured(ctx: Context): Boolean =
        token(ctx).isNotEmpty()

    fun save(ctx: Context, host: String, token: String) {
        ctx.getSharedPreferences(NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_HOST, normalizarHost(host))
            .putString(KEY_TOKEN, token.trim())
            .apply()
    }

    fun normalizarHost(raw: String): String {
        var h = raw.trim()
        if (h.isEmpty()) return h
        // Remove path se colaram a URL completa do monitor
        h = h.replace(Regex("(?i)/agenda-recebimento(/.*)?(\\?.*)?$"), "")
        h = h.replace(Regex("(?i)/monitor-tv(\\?.*)?$"), "")
        if (!h.startsWith("http://") && !h.startsWith("https://")) {
            h = "http://$h"
        }
        return try {
            val u = Uri.parse(h)
            val scheme = (u.scheme ?: "http").lowercase()
            val hostName = u.host ?: return h.trimEnd('/')
            val port = u.port
            if (port > 0) "$scheme://$hostName:$port" else "$scheme://$hostName"
        } catch (_: Exception) {
            h.trimEnd('/')
        }
    }

    fun baseUrl(ctx: Context): String = normalizarHost(host(ctx)).trimEnd('/')

    /** Única página permitida: /agenda-recebimento/tv.html?token=… */
    fun monitorUrl(ctx: Context): String {
        val base = baseUrl(ctx)
        val tok = URLEncoder.encode(token(ctx), "UTF-8")
        return "$base$MONITOR_PATH?token=$tok"
    }

    fun urlDoMonitor(ctx: Context, url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val u = try {
            Uri.parse(url)
        } catch (_: Exception) {
            return false
        }
        val base = Uri.parse(baseUrl(ctx))
        if (u.host != base.host) return false
        if (base.port != -1 && u.port != -1 && u.port != base.port) return false
        val path = (u.path ?: "").trimEnd('/')
        return path == MONITOR_PATH.trimEnd('/')
            || path.startsWith("/agenda-recebimento/")
            || path.startsWith("/api/ar/monitor")
            || path == "/favicon.png"
            || path.startsWith("/fonts")
    }

    fun ehHomeConsultaNfe(url: String?): Boolean {
        if (url.isNullOrBlank()) return false
        val path = try {
            (Uri.parse(url).path ?: "").trimEnd('/')
        } catch (_: Exception) {
            return false
        }
        return path.isEmpty() || path == "/" ||
            path.equals("/index.html", true) ||
            path.equals("/agenda-recebimento.html", true) ||
            path.startsWith("/login")
    }
}
