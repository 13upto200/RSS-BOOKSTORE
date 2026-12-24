# RSS-BOOKSTORE — End-to-End Smoke-Test

Manuelles Runbook für den Erststart nach Installation.
Alle Schritte einmal durchlaufen, bevor eine neue Version als "funktionsfähig" gilt.

---

## Voraussetzungen

| Voraussetzung | Prüfung |
|---|---|
| Chromium-Browser (Chrome, Edge oder Brave) | installiert |
| PowerShell 5.1+ | `$PSVersionTable.PSVersion` |
| Python 3.9+ | `python --version` |
| ZIP entpackt | Ordner `RSS-BOOKSTORE-1.0.0-github` vorhanden |

---

## Phase 1: Extension laden

1. Browser öffnen → `chrome://extensions` (oder `edge://extensions`)
2. **Entwicklermodus** aktivieren (Schalter oben rechts)
3. **Entpackte Erweiterung laden** → Ordner `RSS-BOOKSTORE-1.0.0-github` auswählen
4. Extension erscheint in der Liste ohne Fehlermeldung
5. Extension-ID (32 Zeichen, nur `a–p`) aus der Detailseite kopieren

Erwartetes Ergebnis: Kein Fehler, kein `chrome-extension://` Redirect-Problem.

---

## Phase 2: Native Messaging Host installieren

```powershell
# Im entpackten Ordner RSS-BOOKSTORE-1.0.0-github ausführen:
powershell -NoProfile -ExecutionPolicy Bypass `
  -File .\native_host\install_nm_host.ps1 `
  -ExtensionId <deine-32-zeichen-id>
```

Dry-Run (ohne Registry-Schreibzugriff):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass `
  -File .\native_host\install_nm_host.ps1 `
  -ExtensionId <deine-32-zeichen-id> -DryRun
```

Erwartetes Ergebnis: Meldung `Registered com.file_bricks.rss_bookstore for …`, keine Fehler.
Registry-Schlüssel: `HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.file_bricks.rss_bookstore`

---

## Phase 3: Hilfsprogramm prüfen

1. Browser neu starten, Einstellungen der Erweiterung öffnen
2. **Einträge speichern** auf „als Lesezeichen und Dateien, miteinander abgeglichen“ stellen
3. Einen leeren Testordner eintragen, z. B. `C:\Temp\RSS-BOOKSTORE-test`
4. **Einstellungen speichern** meldet „Gespeichert.“

Meldet es „Gespeichert, aber: …“, sagt der Rest des Satzes, was fehlt; dann Phase 2 wiederholen.

---

## Phase 4: Feed laden

1. Oben die Adresse eines öffentlichen Feeds eintragen, **Hinzufügen** klicken, die Frage des Browsers erlauben
2. Der Feed erscheint mit seinem Namen und ohne Fehlermeldung
3. Unter „Weitere Lesezeichen“ → `RSS` liegt ein Ordner mit den Einträgen
4. Im Testordner liegen dieselben Einträge als `.url`-Dateien

---

## Phase 5: Abgleich in beide Richtungen

1. Ein Lesezeichen des Feeds löschen → seine Datei verschwindet
2. Eine `.url`-Datei des Feeds löschen → ihr Lesezeichen verschwindet
3. Eine Verknüpfung in den Ordner des Feeds legen → sie wird zum Lesezeichen
4. Den Testordner umbenennen und zurückbenennen → kein Lesezeichen verschwindet

---

## Phase 6: Deinstallation (Cleanup nach Test)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass `
  -File .\native_host\install_nm_host.ps1 `
  -ExtensionId <deine-32-zeichen-id> -Uninstall
```

Extension in `chrome://extensions` entfernen.
Testordner löschen.

---

## Bekannte Einschränkungen (Alpha)

- macOS- und Linux-Native-Host existiert noch nicht (nur Windows)
- Keine Browser-Store-Verteilung — ausschließlich Sideloading
