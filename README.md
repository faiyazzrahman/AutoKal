# AutoKal — Live Windows ↔ Android SIM Outbound Caller

AutoKal is a production-ready outbound calling system connecting a **Windows Desktop Control Interface** (`FastAPI` + `pywebview`) with a **Native Android SIM Caller App** (`Kotlin` + `Jetpack Compose` + `InCallService`) through **Supabase** (PostgreSQL + Auth + RLS + Realtime).

Both devices work over the **internet** (Wi-Fi or mobile data) — no USB cable or same-Wi-Fi network is required during calling.

---

## Project Structure

- `backend/` — FastAPI REST + Live WebSocket backend, BD phone normalizer, CSV import/export engine, and per-request Supabase Auth/PostgREST service.
- `windows_app/` — Native Windows desktop launcher (`desktop.py` via Edge WebView2 / `pywebview`) and dynamic UI (`static/index.html`, `styles.css`, `app.js`).
- `android_app/` — Native Kotlin + Jetpack Compose Android Caller App with `AutoKalInCallService` (Default Dialer support), Dual-SIM routing, and `AutoKalBridgeService` (always-on Supabase Realtime foreground service).
- `tests/` — Automated pytest suite covering `Demo csv.csv`, phone normalization, duplicate detection, and API guards.
- `run_autokal.bat` — 1-click launcher for the Windows Desktop App.
- `run_server.bat` — 1-click launcher for LAN/browser web server mode (`http://0.0.0.0:8765`).

---

## Quick Start

### 1. Launch the Windows Desktop App
Double-click **`run_autokal.bat`** or run:
```powershell
.\.venv\Scripts\python.exe windows_app\desktop.py
```
*(Pass `--browser` to open in your web browser instead of the native desktop window.)*

1. Click **Create Account** to register your first user — the first user is automatically promoted to **Team Admin**.
2. Click **★ Demo CSV** (or **⬆ Import CSV**) to load `Demo csv.csv` directly into your live Supabase database.

### 2. Install & Pair the Android SIM Caller App
1. Connect your Android phone via USB (with USB Debugging enabled) and install the built APK:
   ```powershell
   adb install -r android_app\app\build\outputs\apk\debug\app-debug.apk
   ```
   *(Or copy `app-debug.apk` to your phone and install it directly.)*
2. Open **AutoKal Caller** on your phone and **Sign In** with the **same email and password**.
3. Tap **Grant Permissions** (Call Phone, Phone State, Answer Calls, Notifications).
4. Tap **Enable Default Caller Role** (recommended) for 100% reliable remote **End Call**, **Mute**, **Speaker**, **Dual-SIM selection**, and real-time call timer sync.
5. Your Android phone immediately appears **Online** in the Windows header along with its detected SIM cards (`SIM 1`, `SIM 2`).

---

## Keyboard Shortcuts (Windows App)

| Shortcut | Action |
|---|---|
| `F2` | Call selected lead on paired Android SIM |
| `Tab` | End active call |
| `Space` | Save lead edits & advance to next lead (`Ctrl + Enter` while typing notes) |
| `↑` / `↓` | Move between leads in the table |

---

## Running Tests

```powershell
.\.venv\Scripts\python.exe -m pytest tests\test_backend.py -v
```
