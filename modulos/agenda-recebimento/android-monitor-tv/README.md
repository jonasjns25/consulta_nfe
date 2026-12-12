# Monitor Portão — APK Android / Android TV

App WebView só do monitor da Agenda de Recebimento.

## Instalar

1. Copie o APK: `app/build/outputs/apk/debug/app-debug.apk`
2. Instale na TV/celular (permitir fontes desconhecidas).
3. Abra **Monitor Portão** e informe:
   - Servidor: `192.168.1.206:3008` (ou o IP do Consulta NF-e)
   - Token: valor de `AR_MONITOR_TOKEN` no `.env`

Pressione **Menu** no controle (ou toque longo) para recarregar / reabrir configurações.

## Gerar de novo

```bat
cd android-monitor-tv
set ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk
gradlew.bat assembleDebug
```
