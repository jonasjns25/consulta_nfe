package br.com.hiperneto.monitortv

import android.content.Intent
import android.os.Bundle
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import br.com.hiperneto.monitortv.databinding.ActivitySettingsBinding

class SettingsActivity : AppCompatActivity() {
    private lateinit var binding: ActivitySettingsBinding

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivitySettingsBinding.inflate(layoutInflater)
        setContentView(binding.root)

        binding.inputHost.setText(Prefs.host(this))
        binding.inputToken.setText(Prefs.token(this))

        binding.btnSave.setOnClickListener {
            val host = binding.inputHost.text?.toString().orEmpty().trim()
            val token = binding.inputToken.text?.toString().orEmpty().trim()
            if (host.isEmpty()) {
                Toast.makeText(this, "Informe o IP:porta do servidor.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            if (token.isEmpty()) {
                Toast.makeText(this, "Informe o token do monitor.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            if (host.contains("localhost", ignoreCase = true) || host.contains("127.0.0.1")) {
                Toast.makeText(
                    this,
                    "Na TV não use localhost — use o IP do PC/servidor (ex.: 192.168.1.206:3008).",
                    Toast.LENGTH_LONG
                ).show()
            }
            Prefs.save(this, host, token)
            Toast.makeText(this, Prefs.monitorUrl(this), Toast.LENGTH_LONG).show()
            startActivity(
                Intent(this, MainActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
            )
            finish()
        }
    }
}
